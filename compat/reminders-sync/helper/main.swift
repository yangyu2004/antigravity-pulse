import EventKit
import Foundation

// Hard-coded sole Reminders list allowed for any read/write/delete operation.
private let ALLOWED_LIST_TITLE = "Pulse待办"
private let MAX_STDIN_BYTES = 1024 * 1024
private let MAX_LOG_BYTES = 1024 * 1024
private let RUN_SYNC_TIMEOUT_SEC: TimeInterval = 90.0
private let ID_REGEX = try! NSRegularExpression(pattern: "\\A[a-zA-Z0-9_-]{4,64}\\z")
private let DATE_REGEX = try! NSRegularExpression(pattern: "^(\\d{4})-(\\d{2})-(\\d{2})$")
private let ANCHOR_REGEX = try! NSRegularExpression(pattern: "\\[pulse:([a-zA-Z0-9_-]{4,64})\\]")

private let EXIT_OK: Int32 = 0
private let EXIT_RUNTIME_ERR: Int32 = 1
private let EXIT_GUARD_ERR: Int32 = 2
private let EXIT_NOT_FOUND: Int32 = 3

private var globalResultFile: String? = nil

private final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: T
    init(_ value: T) { self._value = value }
    var value: T {
        get { lock.lock(); defer { lock.unlock() }; return _value }
        set { lock.lock(); defer { lock.unlock() }; _value = newValue }
    }
}

private func writeFileAtomicPrivate(path: String, data: Data) throws {
    let url = URL(fileURLWithPath: path)
    let dir = url.deletingLastPathComponent()
    let fm = FileManager.default
    var isDir: ObjCBool = false
    if !fm.fileExists(atPath: dir.path, isDirectory: &isDir) {
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }
    let tmpPath = dir.appendingPathComponent(".\(url.lastPathComponent).\(getpid()).\(UUID().uuidString.prefix(8)).tmp").path
    let fd = open(tmpPath, O_CREAT | O_EXCL | O_WRONLY, 0o600)
    guard fd >= 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    defer {
        if fm.fileExists(atPath: tmpPath) {
            try? fm.removeItem(atPath: tmpPath)
        }
    }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    try handle.write(contentsOf: data)
    try handle.synchronize()
    handle.closeFile()
    guard rename(tmpPath, path) == 0 else {
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
}

private func truncateLogInPlaceIfNeeded(path: String, maxBytes: Int) {
    let fm = FileManager.default
    guard fm.fileExists(atPath: path) else { return }
    try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
    guard let attrs = try? fm.attributesOfItem(atPath: path),
          let sizeNum = attrs[.size] as? NSNumber else { return }
    let size = sizeNum.intValue
    guard size > maxBytes else { return }
    let keep = max(1024, maxBytes / 2)
    guard let fh = FileHandle(forUpdatingAtPath: path) else { return }
    defer { fh.closeFile() }
    do {
        try fh.seek(toOffset: UInt64(max(0, size - keep)))
        var tail = fh.readDataToEndOfFile()
        if let nlIdx = tail.firstIndex(of: 0x0A), nlIdx + 1 < tail.count {
            tail = tail.subdata(in: (nlIdx + 1)..<tail.count)
        }
        var combined = Data("[log truncated due to size limit]\n".utf8)
        combined.append(tail)
        try fh.seek(toOffset: 0)
        try fh.write(contentsOf: combined)
        try fh.truncate(atOffset: UInt64(combined.count))
        try fh.synchronize()
    } catch {
        // Best-effort truncation; do not break sync on log I/O issues.
    }
}

private func appendBoundedLog(path: String, text: String, maxBytes: Int = MAX_LOG_BYTES) {
    let fm = FileManager.default
    let url = URL(fileURLWithPath: path)
    let dir = url.deletingLastPathComponent()
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
    if !fm.fileExists(atPath: path) {
        let fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0o600)
        if fd >= 0 { close(fd) }
    } else {
        truncateLogInPlaceIfNeeded(path: path, maxBytes: maxBytes)
    }
    let clean = text.replacingOccurrences(of: "\r", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return }
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let line = "\(fmt.string(from: Date())) \(clean.prefix(2000))\n"
    let fd = open(path, O_CREAT | O_APPEND | O_WRONLY, 0o600)
    guard fd >= 0 else { return }
    let fh = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    try? fh.write(contentsOf: Data(line.utf8))
    try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
}

private func emitJSON(_ obj: [String: Any], exitCode: Int32) -> Never {
    let data: Data
    do {
        data = try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    } catch {
        let fallback = Data("{\"ok\":false,\"error\":\"json_encode_failed\"}\n".utf8)
        if let rf = globalResultFile, !rf.isEmpty {
            try? writeFileAtomicPrivate(path: rf, data: fallback)
        }
        FileHandle.standardOutput.write(fallback)
        exit(EXIT_RUNTIME_ERR)
    }
    var out = data
    out.append(Data("\n".utf8))
    if let rf = globalResultFile, !rf.isEmpty {
        try? writeFileAtomicPrivate(path: rf, data: out)
    }
    FileHandle.standardOutput.write(out)
    exit(exitCode)
}

private func fail(_ code: String, _ message: String, exitCode: Int32 = EXIT_RUNTIME_ERR) -> Never {
    emitJSON(["ok": false, "error": code, "message": message], exitCode: exitCode)
}

private func isValidId(_ value: String) -> Bool {
    let range = NSRange(location: 0, length: value.utf16.count)
    return ID_REGEX.firstMatch(in: value, range: range) != nil
}

// Returns raw anchor matches WITHOUT deduplication so duplicated [pulse:x] tokens are rejected.
private func rawAnchorMatches(from text: String) -> [String] {
    let ns = text as NSString
    let range = NSRange(location: 0, length: ns.length)
    var found: [String] = []
    for match in ANCHOR_REGEX.matches(in: text, range: range) {
        if match.numberOfRanges >= 2 {
            found.append(ns.substring(with: match.range(at: 1)))
        }
    }
    return found
}

private func stripAnchors(from text: String) -> String {
    let ns = text as NSString
    let range = NSRange(location: 0, length: ns.length)
    let stripped = ANCHOR_REGEX.stringByReplacingMatches(in: text, range: range, withTemplate: "")
    return stripped.trimmingCharacters(in: .whitespacesAndNewlines)
}

private func normalizeTrimmedLines(_ text: String) -> String {
    let normalized = text
        .replacingOccurrences(of: "\r\n", with: "\n")
        .replacingOccurrences(of: "\r", with: "\n")
    var lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map {
        var s = String($0)
        while let last = s.last, last == " " || last == "\t" { s.removeLast() }
        return s
    }
    while let first = lines.first, first.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeFirst() }
    while let last = lines.last, last.trimmingCharacters(in: .whitespaces).isEmpty { lines.removeLast() }
    return lines.joined(separator: "\n")
}

private func isoString(_ date: Date?) -> Any {
    guard let date = date else { return NSNull() }
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fmt.string(from: date)
}

private func parseDueComponents(_ raw: String?) -> DateComponents? {
    guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
        return nil
    }
    let ns = raw as NSString
    let range = NSRange(location: 0, length: ns.length)
    guard let match = DATE_REGEX.firstMatch(in: raw, range: range),
          let y = Int(ns.substring(with: match.range(at: 1))),
          let m = Int(ns.substring(with: match.range(at: 2))),
          let d = Int(ns.substring(with: match.range(at: 3))),
          y >= 2000 && y <= 2100 else {
        fail("invalid_due_date", "dueDate must be YYYY-MM-DD", exitCode: EXIT_GUARD_ERR)
    }
    let cal = Calendar(identifier: .gregorian)
    var comps = DateComponents()
    comps.calendar = cal
    comps.year = y
    comps.month = m
    comps.day = d
    // Pure year/month/day components only (no hour/minute/second -> no alarm ringing).
    guard let verified = cal.date(from: comps) else {
        fail("invalid_due_date", "Invalid Gregorian calendar date", exitCode: EXIT_GUARD_ERR)
    }
    let roundTrip = cal.dateComponents([.year, .month, .day], from: verified)
    guard roundTrip.year == y && roundTrip.month == m && roundTrip.day == d else {
        fail("invalid_due_date", "Invalid Gregorian calendar date", exitCode: EXIT_GUARD_ERR)
    }
    return comps
}

private func formatDueDate(_ comps: DateComponents?) -> String? {
    guard let comps = comps, let y = comps.year, let m = comps.month, let d = comps.day else {
        return nil
    }
    return String(format: "%04d-%02d-%02d", y, m, d)
}

private func authStatusInfo() -> (status: String, authorized: Bool) {
    let st = EKEventStore.authorizationStatus(for: .reminder)
    if #available(macOS 14.0, *) {
        switch st {
        case .fullAccess: return ("fullAccess", true)
        case .writeOnly: return ("writeOnly", false)
        case .denied: return ("denied", false)
        case .restricted: return ("restricted", false)
        case .notDetermined: return ("notDetermined", false)
        @unknown default: return ("unknown", false)
        }
    } else {
        switch st {
        case .authorized: return ("authorized", true)
        case .denied: return ("denied", false)
        case .restricted: return ("restricted", false)
        case .notDetermined: return ("notDetermined", false)
        default: return ("unknown", false)
        }
    }
}

private func requireAuthorized() {
    let info = authStatusInfo()
    if !info.authorized {
        fail("not_authorized", "Reminders full access not granted (status=\(info.status))", exitCode: EXIT_GUARD_ERR)
    }
}

private func sourceTypeName(_ t: EKSourceType) -> String {
    switch t {
    case .local: return "local"
    case .exchange: return "exchange"
    case .calDAV: return "calDAV"
    case .mobileMe: return "mobileMe"
    case .subscribed: return "subscribed"
    case .birthdays: return "birthdays"
    @unknown default: return "unknown"
    }
}

private func serializeReminder(_ r: EKReminder, cal: EKCalendar) -> [String: Any] {
    return [
        "itemId": r.calendarItemIdentifier,
        "externalId": r.calendarItemExternalIdentifier ?? "",
        "listId": cal.calendarIdentifier,
        "listTitle": cal.title,
        "title": r.title ?? "",
        "notes": r.notes ?? "",
        "completed": r.isCompleted,
        "completionDate": isoString(r.completionDate),
        "dueDate": formatDueDate(r.dueDateComponents) as Any? ?? NSNull(),
        "priority": r.priority,
        "creationDate": isoString(r.creationDate),
        "lastModifiedDate": isoString(r.lastModifiedDate),
        "hasAlarms": !(r.alarms?.isEmpty ?? true),
    ]
}

private func resolveTargetCalendar(store: EKEventStore, listId: String) -> EKCalendar {
    let trimmed = listId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        fail("calendar_guard_failed", "list-id is required", exitCode: EXIT_GUARD_ERR)
    }
    guard let cal = store.calendar(withIdentifier: trimmed) else {
        fail("calendar_not_found", "Reminders list not found for given list-id", exitCode: EXIT_NOT_FOUND)
    }
    guard cal.allowedEntityTypes.contains(.reminder) else {
        fail("calendar_guard_failed", "Calendar does not allow reminders", exitCode: EXIT_GUARD_ERR)
    }
    guard cal.calendarIdentifier == trimmed && cal.title == ALLOWED_LIST_TITLE else {
        fail("calendar_guard_failed", "Refused to access calendar outside \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
    }
    guard cal.allowsContentModifications else {
        fail("calendar_readonly", "Target calendar \(ALLOWED_LIST_TITLE) is read-only", exitCode: EXIT_GUARD_ERR)
    }
    return cal
}

private func fetchReminders(store: EKEventStore, in cal: EKCalendar) -> [EKReminder] {
    guard cal.title == ALLOWED_LIST_TITLE else {
        fail("calendar_guard_failed", "Refused to fetch outside \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
    }
    let predicate = store.predicateForReminders(in: [cal])
    let sem = DispatchSemaphore(value: 0)
    let box = LockedBox<[EKReminder]?>(nil)
    store.fetchReminders(matching: predicate) { items in
        let filtered = (items ?? []).filter {
            $0.calendar?.calendarIdentifier == cal.calendarIdentifier &&
            $0.calendar?.title == ALLOWED_LIST_TITLE
        }
        box.value = filtered
        sem.signal()
    }
    if sem.wait(timeout: .now() + 30.0) == .timedOut {
        fail("fetch_timeout", "Timed out fetching reminders from \(ALLOWED_LIST_TITLE)")
    }
    return box.value ?? []
}

private func resolveTargetReminder(store: EKEventStore, cal: EKCalendar, itemId: String) -> EKReminder {
    let trimmed = itemId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
        fail("invalid_item_id", "item-id is required", exitCode: EXIT_GUARD_ERR)
    }
    var found: EKReminder? = nil
    if let direct = store.calendarItem(withIdentifier: trimmed) as? EKReminder {
        guard direct.calendar?.calendarIdentifier == cal.calendarIdentifier &&
              direct.calendar?.title == ALLOWED_LIST_TITLE else {
            fail("calendar_guard_failed", "Reminder does not belong to \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
        }
        found = direct
    } else {
        let items = fetchReminders(store: store, in: cal)
        found = items.first { $0.calendarItemIdentifier == trimmed }
    }
    guard let reminder = found else {
        fail("item_not_found", "Reminder not found in \(ALLOWED_LIST_TITLE)", exitCode: EXIT_NOT_FOUND)
    }
    guard reminder.calendar?.calendarIdentifier == cal.calendarIdentifier &&
          reminder.calendar?.title == ALLOWED_LIST_TITLE else {
        fail("calendar_guard_failed", "Reminder calendar mismatch", exitCode: EXIT_GUARD_ERR)
    }
    return reminder
}

private func parseFlags(_ args: [String]) -> [String: String] {
    var out: [String: String] = [:]
    var i = 0
    while i < args.count {
        let arg = args[i]
        // Ignore LaunchServices legacy process serial number arg if launched via `open -a`.
        if arg.hasPrefix("-psn_") {
            i += 1
            continue
        }
        guard arg.hasPrefix("--") else {
            fail("invalid_arg", "Unexpected argument: \(arg)", exitCode: EXIT_GUARD_ERR)
        }
        let body = String(arg.dropFirst(2))
        if let eq = body.firstIndex(of: "=") {
            out[String(body[..<eq])] = String(body[body.index(after: eq)...])
        } else if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
            out[body] = args[i + 1]
            i += 1
        } else {
            out[body] = "true"
        }
        i += 1
    }
    return out
}

private func readInputJSON(inputFile: String?) -> [String: Any] {
    let data: Data
    if let path = inputFile, !path.isEmpty {
        let fm = FileManager.default
        guard let attrs = try? fm.attributesOfItem(atPath: path),
              let sz = attrs[.size] as? NSNumber,
              sz.intValue <= MAX_STDIN_BYTES else {
            fail("input_invalid", "Input file missing or exceeded 1 MiB", exitCode: EXIT_GUARD_ERR)
        }
        guard let loaded = fm.contents(atPath: path) else {
            fail("input_invalid", "Failed to read input file", exitCode: EXIT_GUARD_ERR)
        }
        data = loaded
    } else {
        data = FileHandle.standardInput.readData(ofLength: MAX_STDIN_BYTES + 1)
    }
    if data.count > MAX_STDIN_BYTES {
        fail("stdin_too_large", "Input payload exceeded 1 MiB", exitCode: EXIT_GUARD_ERR)
    }
    guard !data.isEmpty else {
        fail("empty_stdin", "JSON payload required", exitCode: EXIT_GUARD_ERR)
    }
    guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        fail("invalid_json", "Failed to parse JSON payload", exitCode: EXIT_GUARD_ERR)
    }
    return obj
}

private func pickPreferredSource(store: EKEventStore, reminderCalendars: [EKCalendar]) -> EKSource? {
    let reminderSourceIds = Set(reminderCalendars.compactMap { $0.source?.sourceIdentifier })
    let defaultSource = store.defaultCalendarForNewReminders()?.source
    let usableSources = store.sources.filter {
        $0.sourceType != .subscribed && $0.sourceType != .birthdays
    }
    if let s = usableSources.first(where: {
        $0.sourceType == .calDAV &&
        $0.title.localizedCaseInsensitiveContains("icloud") &&
        reminderSourceIds.contains($0.sourceIdentifier)
    }) {
        return s
    }
    if let ds = defaultSource, ds.sourceType == .calDAV {
        return ds
    }
    if let s = usableSources.first(where: {
        $0.sourceType == .calDAV && reminderSourceIds.contains($0.sourceIdentifier)
    }) {
        return s
    }
    if let ds = defaultSource, ds.sourceType != .subscribed && ds.sourceType != .birthdays {
        return ds
    }
    return usableSources.first(where: { $0.sourceType == .local })
}

private func calendarScore(_ cal: EKCalendar) -> Int {
    guard let src = cal.source else { return 0 }
    if src.sourceType == .calDAV && src.title.localizedCaseInsensitiveContains("icloud") { return 40 }
    if src.sourceType == .calDAV { return 30 }
    if src.sourceType == .exchange { return 20 }
    if src.sourceType == .local { return 10 }
    return 5
}

private func cmdAuthStatus() -> Never {
    // Pure static class query — never constructs EKEventStore and never triggers TCC prompt.
    let info = authStatusInfo()
    emitJSON(["ok": true, "status": info.status, "authorized": info.authorized], exitCode: EXIT_OK)
}

private func cmdRequestAuth() -> Never {
    let before = authStatusInfo()
    if before.authorized {
        emitJSON(["ok": true, "status": before.status, "authorized": true, "prompted": false], exitCode: EXIT_OK)
    }
    let store = EKEventStore()
    let sem = DispatchSemaphore(value: 0)
    let grantedBox = LockedBox<Bool>(false)
    let errorBox = LockedBox<String?>(nil)
    if #available(macOS 14.0, *) {
        store.requestFullAccessToReminders { granted, error in
            grantedBox.value = granted
            errorBox.value = error?.localizedDescription
            sem.signal()
        }
    } else {
        store.requestAccess(to: .reminder) { granted, error in
            grantedBox.value = granted
            errorBox.value = error?.localizedDescription
            sem.signal()
        }
    }
    if sem.wait(timeout: .now() + 120.0) == .timedOut {
        fail("auth_timeout", "Timed out waiting for Reminders authorization prompt")
    }
    let after = authStatusInfo()
    var resp: [String: Any] = [
        "ok": true,
        "status": after.status,
        "authorized": after.authorized && grantedBox.value,
        "prompted": true,
    ]
    if let errMsg = errorBox.value, !errMsg.isEmpty {
        resp["errorMessage"] = errMsg
    }
    emitJSON(resp, exitCode: EXIT_OK)
}

private func cmdEnsureList(flags: [String: String]) -> Never {
    let name = flags["name"] ?? ALLOWED_LIST_TITLE
    guard name == ALLOWED_LIST_TITLE else {
        fail("list_name_guard_failed", "Only \(ALLOWED_LIST_TITLE) is allowed", exitCode: EXIT_GUARD_ERR)
    }
    let noCreate = (flags["no-create"] ?? "").lowercased() == "true"
    let preferredId = (flags["preferred-list-id"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

    requireAuthorized()
    let store = EKEventStore()
    let reminderCals = store.calendars(for: .reminder)
    // Filter out read-only calendars matching ALLOWED_LIST_TITLE.
    let matches = reminderCals.filter { $0.title == ALLOWED_LIST_TITLE && $0.allowsContentModifications }

    var chosen: EKCalendar? = nil
    var preferredMatched = false
    if !preferredId.isEmpty {
        if let exact = matches.first(where: { $0.calendarIdentifier == preferredId }) {
            chosen = exact
            preferredMatched = true
        }
    }
    if chosen == nil && !matches.isEmpty {
        chosen = matches.sorted { calendarScore($0) > calendarScore($1) }.first
    }

    if let cal = chosen {
        emitJSON([
            "ok": true,
            "found": true,
            "created": false,
            "preferredMatched": preferredMatched,
            "listId": cal.calendarIdentifier,
            "listTitle": cal.title,
            "sourceTitle": cal.source?.title ?? "",
            "sourceType": cal.source.map { sourceTypeName($0.sourceType) } ?? "unknown",
            "multipleMatches": matches.count > 1,
        ], exitCode: EXIT_OK)
    }

    if noCreate {
        emitJSON([
            "ok": true,
            "found": false,
            "created": false,
            "preferredMatched": false,
            "listId": NSNull(),
            "listTitle": ALLOWED_LIST_TITLE,
        ], exitCode: EXIT_OK)
    }

    guard let source = pickPreferredSource(store: store, reminderCalendars: reminderCals) else {
        fail("no_source", "No writable Reminders source available")
    }
    let newCal = EKCalendar(for: .reminder, eventStore: store)
    newCal.title = ALLOWED_LIST_TITLE
    newCal.source = source
    do {
        try store.saveCalendar(newCal, commit: true)
    } catch {
        fail("create_list_failed", error.localizedDescription)
    }
    emitJSON([
        "ok": true,
        "found": true,
        "created": true,
        "preferredMatched": false,
        "listId": newCal.calendarIdentifier,
        "listTitle": newCal.title,
        "sourceTitle": source.title,
        "sourceType": sourceTypeName(source.sourceType),
        "multipleMatches": false,
    ], exitCode: EXIT_OK)
}

private func cmdList(flags: [String: String]) -> Never {
    requireAuthorized()
    let store = EKEventStore()
    let cal = resolveTargetCalendar(store: store, listId: flags["list-id"] ?? "")
    let items = fetchReminders(store: store, in: cal)
    emitJSON([
        "ok": true,
        "listId": cal.calendarIdentifier,
        "listTitle": cal.title,
        "items": items.map { serializeReminder($0, cal: cal) },
    ], exitCode: EXIT_OK)
}

private func cmdBindAnchor(flags: [String: String]) -> Never {
    let payload = readInputJSON(inputFile: flags["input-file"])
    guard let anchorId = payload["anchorId"] as? String, isValidId(anchorId) else {
        fail("invalid_anchor_id", "Valid anchorId is required", exitCode: EXIT_GUARD_ERR)
    }
    let itemId = (payload["itemId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !itemId.isEmpty else {
        fail("invalid_item_id", "bind-anchor requires existing itemId", exitCode: EXIT_GUARD_ERR)
    }
    requireAuthorized()
    let store = EKEventStore()
    let cal = resolveTargetCalendar(store: store, listId: flags["list-id"] ?? "")
    let reminder = resolveTargetReminder(store: store, cal: cal, itemId: itemId)

    let existingRaw = rawAnchorMatches(from: reminder.notes ?? "")
    guard existingRaw.isEmpty else {
        fail("anchor_guard_failed", "Reminder already carries an anchor; bind-anchor only attaches to unanchored items", exitCode: EXIT_GUARD_ERR)
    }
    let allInList = fetchReminders(store: store, in: cal)
    if allInList.contains(where: {
        $0.calendarItemIdentifier != reminder.calendarItemIdentifier &&
        rawAnchorMatches(from: $0.notes ?? "").contains(anchorId)
    }) {
        fail("duplicate_anchor_exists", "Another reminder in \(ALLOWED_LIST_TITLE) already carries [pulse:\(anchorId)]", exitCode: EXIT_GUARD_ERR)
    }
    let existingBody = normalizeTrimmedLines(reminder.notes ?? "")
    let expectedNotes = existingBody.isEmpty ? "[pulse:\(anchorId)]" : "\(existingBody)\n[pulse:\(anchorId)]"
    guard rawAnchorMatches(from: expectedNotes) == [anchorId] else {
        fail("anchor_guard_failed", "Resulting anchor text is malformed", exitCode: EXIT_GUARD_ERR)
    }
    reminder.notes = expectedNotes

    guard reminder.calendar?.calendarIdentifier == cal.calendarIdentifier &&
          reminder.calendar?.title == ALLOWED_LIST_TITLE else {
        fail("calendar_guard_failed", "Refused to save outside \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
    }
    do {
        try store.save(reminder, commit: true)
    } catch {
        fail("save_failed", error.localizedDescription)
    }
    emitJSON([
        "ok": true,
        "bound": true,
        "item": serializeReminder(reminder, cal: cal),
    ], exitCode: EXIT_OK)
}

private func cmdUpsert(flags: [String: String]) -> Never {
    let payload = readInputJSON(inputFile: flags["input-file"])
    guard let anchorId = payload["anchorId"] as? String, isValidId(anchorId) else {
        fail("invalid_anchor_id", "Valid anchorId is required", exitCode: EXIT_GUARD_ERR)
    }
    let itemId = (payload["itemId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let onlyNotes = (payload["onlyNotes"] as? Bool) ?? false
    guard let notes = payload["notes"] as? String else {
        fail("invalid_notes", "notes string is required", exitCode: EXIT_GUARD_ERR)
    }
    // Reject missing, mismatched, or duplicated [pulse:<id>] tokens.
    let newRawAnchors = rawAnchorMatches(from: notes)
    guard newRawAnchors == [anchorId] else {
        fail("anchor_guard_failed", "Payload notes must contain exact single anchor [pulse:\(anchorId)]", exitCode: EXIT_GUARD_ERR)
    }

    requireAuthorized()
    let store = EKEventStore()
    let cal = resolveTargetCalendar(store: store, listId: flags["list-id"] ?? "")

    let reminder: EKReminder
    let created: Bool
    if !itemId.isEmpty {
        reminder = resolveTargetReminder(store: store, cal: cal, itemId: itemId)
        let existingRaw = rawAnchorMatches(from: reminder.notes ?? "")
        // Strict guard: never overwrite unanchored or differently anchored reminders.
        guard existingRaw == [anchorId] else {
            fail("anchor_guard_failed", "Target reminder must carry exact single anchor [pulse:\(anchorId)]", exitCode: EXIT_GUARD_ERR)
        }
        created = false
    } else {
        if onlyNotes {
            fail("invalid_item_id", "onlyNotes requires an existing itemId", exitCode: EXIT_GUARD_ERR)
        }
        // Idempotency guard: refuse creating a duplicate if anchor already exists in Pulse待办.
        let existing = fetchReminders(store: store, in: cal)
        if existing.contains(where: { rawAnchorMatches(from: $0.notes ?? "").contains(anchorId) }) {
            fail("duplicate_anchor_exists", "Reminder with anchor [pulse:\(anchorId)] already exists", exitCode: EXIT_GUARD_ERR)
        }
        reminder = EKReminder(eventStore: store)
        reminder.calendar = cal
        created = true
    }

    if onlyNotes {
        reminder.notes = notes
    } else {
        guard let title = payload["title"] as? String else {
            fail("invalid_title", "title string is required", exitCode: EXIT_GUARD_ERR)
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty else {
            fail("invalid_title", "title cannot be empty", exitCode: EXIT_GUARD_ERR)
        }
        // Strict explicit type & presence checks (no silent fallback overwriting completed/priority).
        guard let prioNum = payload["priority"] as? NSNumber,
              CFGetTypeID(prioNum) != CFBooleanGetTypeID() else {
            fail("invalid_priority", "explicit integer priority (0,1,5,9) is required", exitCode: EXIT_GUARD_ERR)
        }
        let priority = prioNum.intValue
        guard [0, 1, 5, 9].contains(priority) else {
            fail("invalid_priority", "priority must be one of 0, 1, 5, 9", exitCode: EXIT_GUARD_ERR)
        }
        guard let completedNum = payload["completed"] as? NSNumber,
              CFGetTypeID(completedNum) == CFBooleanGetTypeID() else {
            fail("invalid_completed", "explicit boolean completed is required", exitCode: EXIT_GUARD_ERR)
        }
        let completed = completedNum.boolValue

        var desiredDue: DateComponents? = nil
        var hasDueKey = false
        if let rawDue = payload["dueDate"] {
            hasDueKey = true
            if rawDue is NSNull {
                desiredDue = nil
            } else if let dueStr = rawDue as? String {
                desiredDue = parseDueComponents(dueStr)
            } else {
                fail("invalid_due_date", "dueDate must be string or null", exitCode: EXIT_GUARD_ERR)
            }
        }

        reminder.title = cleanTitle
        reminder.notes = notes
        reminder.priority = priority
        if hasDueKey {
            let currentYMD = formatDueDate(reminder.dueDateComponents)
            let desiredYMD = formatDueDate(desiredDue)
            if currentYMD != desiredYMD {
                // Pure Y/M/D DateComponents only (never adds EKAlarm).
                reminder.dueDateComponents = desiredDue
            }
        }
        if reminder.isCompleted != completed {
            reminder.isCompleted = completed
        }
    }

    guard reminder.calendar?.calendarIdentifier == cal.calendarIdentifier &&
          reminder.calendar?.title == ALLOWED_LIST_TITLE else {
        fail("calendar_guard_failed", "Refused to save outside \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
    }
    do {
        try store.save(reminder, commit: true)
    } catch {
        fail("save_failed", error.localizedDescription)
    }
    emitJSON([
        "ok": true,
        "created": created,
        "item": serializeReminder(reminder, cal: cal),
    ], exitCode: EXIT_OK)
}

private func cmdSetCompleted(flags: [String: String]) -> Never {
    guard let rawCompleted = flags["completed"]?.lowercased(),
          rawCompleted == "true" || rawCompleted == "false" else {
        fail("invalid_completed", "completed must be true or false", exitCode: EXIT_GUARD_ERR)
    }
    guard let reqAnchor = flags["require-anchor"], isValidId(reqAnchor) else {
        fail("anchor_guard_failed", "set-completed requires valid --require-anchor=<pulse_id>", exitCode: EXIT_GUARD_ERR)
    }
    let completed = rawCompleted == "true"
    requireAuthorized()
    let store = EKEventStore()
    let cal = resolveTargetCalendar(store: store, listId: flags["list-id"] ?? "")
    let reminder = resolveTargetReminder(store: store, cal: cal, itemId: flags["item-id"] ?? "")

    let existingRaw = rawAnchorMatches(from: reminder.notes ?? "")
    guard existingRaw == [reqAnchor] else {
        fail("anchor_guard_failed", "Reminder anchor does not match exact single [pulse:\(reqAnchor)]", exitCode: EXIT_GUARD_ERR)
    }

    var changed = false
    if reminder.isCompleted != completed {
        reminder.isCompleted = completed
        guard reminder.calendar?.calendarIdentifier == cal.calendarIdentifier &&
              reminder.calendar?.title == ALLOWED_LIST_TITLE else {
            fail("calendar_guard_failed", "Refused to save outside \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
        }
        do {
            try store.save(reminder, commit: true)
            changed = true
        } catch {
            fail("save_failed", error.localizedDescription)
        }
    }
    emitJSON([
        "ok": true,
        "changed": changed,
        "item": serializeReminder(reminder, cal: cal),
    ], exitCode: EXIT_OK)
}

private func cmdDelete(flags: [String: String]) -> Never {
    guard let reqAnchor = flags["require-anchor"], isValidId(reqAnchor) else {
        fail("anchor_guard_failed", "delete requires valid --require-anchor=<pulse_id>", exitCode: EXIT_GUARD_ERR)
    }
    requireAuthorized()
    let store = EKEventStore()
    let cal = resolveTargetCalendar(store: store, listId: flags["list-id"] ?? "")
    let reminder = resolveTargetReminder(store: store, cal: cal, itemId: flags["item-id"] ?? "")

    let existingRaw = rawAnchorMatches(from: reminder.notes ?? "")
    guard existingRaw == [reqAnchor] else {
        fail("anchor_guard_failed", "Refused to delete reminder without exact single anchor [pulse:\(reqAnchor)]", exitCode: EXIT_GUARD_ERR)
    }
    guard reminder.calendar?.calendarIdentifier == cal.calendarIdentifier &&
          reminder.calendar?.title == ALLOWED_LIST_TITLE else {
        fail("calendar_guard_failed", "Refused to delete outside \(ALLOWED_LIST_TITLE)", exitCode: EXIT_GUARD_ERR)
    }
    let deletedId = reminder.calendarItemIdentifier
    do {
        try store.remove(reminder, commit: true)
    } catch {
        fail("delete_failed", error.localizedDescription)
    }
    emitJSON(["ok": true, "deletedItemId": deletedId, "anchorId": reqAnchor], exitCode: EXIT_OK)
}

private func cmdRunSync(flags: [String: String]) -> Never {
    // Entry point invoked directly by launchd or `open -W -n -a PulseRemindersSync.app --args run-sync ...`
    // so macOS TCC attributes Reminders access strictly to PulseRemindersSync.app itself.
    umask(0o077)
    let fm = FileManager.default
    guard let pythonPath = flags["python"], pythonPath.hasPrefix("/"), fm.isExecutableFile(atPath: pythonPath) else {
        fail("invalid_python", "run-sync requires absolute executable --python=<path>", exitCode: EXIT_GUARD_ERR)
    }
    guard let enginePath = flags["engine"], enginePath.hasPrefix("/"), fm.fileExists(atPath: enginePath) else {
        fail("invalid_engine", "run-sync requires absolute --engine=<path>", exitCode: EXIT_GUARD_ERR)
    }
    let mode = (flags["dry-run"]?.lowercased() == "true") ? "--dry-run" : "--once"
    let logDir = flags["log-dir"] ?? ""
    if !logDir.isEmpty {
        try? fm.createDirectory(atPath: logDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: logDir)
        truncateLogInPlaceIfNeeded(path: "\(logDir)/launchd.out.log", maxBytes: MAX_LOG_BYTES)
        truncateLogInPlaceIfNeeded(path: "\(logDir)/launchd.err.log", maxBytes: MAX_LOG_BYTES)
    }
    let runnerLog = logDir.isEmpty ? "" : "\(logDir)/runner.log"
    let helperPath = Bundle.main.executablePath ?? CommandLine.arguments[0]

    var childArgs = [enginePath, mode, "--helper", helperPath]
    if let v = flags["todos-file"], !v.isEmpty { childArgs.append("--todos-file=\(v)") }
    if let v = flags["todo-cli"], !v.isEmpty { childArgs.append("--todo-cli=\(v)") }
    if let v = flags["state-file"], !v.isEmpty { childArgs.append("--state-file=\(v)") }
    if let v = flags["log-file"], !v.isEmpty { childArgs.append("--log-file=\(v)") }
    if let v = flags["list-id"], !v.isEmpty { childArgs.append("--list-id=\(v)") }
    if let v = flags["list-name"], !v.isEmpty { childArgs.append("--list-name=\(v)") }
    if flags["allow-mass-delete"]?.lowercased() == "true" { childArgs.append("--allow-mass-delete") }
    if flags["json"]?.lowercased() == "true" { childArgs.append("--json") }

    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: pythonPath)
    proc.arguments = childArgs
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = errPipe

    let outBox = LockedBox<Data>(Data())
    let errBox = LockedBox<Data>(Data())
    let ioGroup = DispatchGroup()
    ioGroup.enter()
    DispatchQueue.global(qos: .utility).async {
        outBox.value = outPipe.fileHandleForReading.readDataToEndOfFile()
        ioGroup.leave()
    }
    ioGroup.enter()
    DispatchQueue.global(qos: .utility).async {
        errBox.value = errPipe.fileHandleForReading.readDataToEndOfFile()
        ioGroup.leave()
    }

    let termSem = DispatchSemaphore(value: 0)
    proc.terminationHandler = { _ in termSem.signal() }
    do {
        try proc.run()
    } catch {
        if !runnerLog.isEmpty { appendBoundedLog(path: runnerLog, text: "[ERROR] spawn_failed: \(error.localizedDescription)") }
        fail("spawn_failed", error.localizedDescription)
    }

    if termSem.wait(timeout: .now() + RUN_SYNC_TIMEOUT_SEC) == .timedOut {
        proc.terminate()
        if termSem.wait(timeout: .now() + 3.0) == .timedOut {
            kill(proc.processIdentifier, SIGKILL)
        }
        if !runnerLog.isEmpty { appendBoundedLog(path: runnerLog, text: "[ERROR] run_sync_timeout after \(Int(RUN_SYNC_TIMEOUT_SEC))s") }
        fail("run_sync_timeout", "sync_engine timed out after \(Int(RUN_SYNC_TIMEOUT_SEC))s")
    }
    _ = ioGroup.wait(timeout: .now() + 5.0)

    let outData = outBox.value
    let errData = errBox.value
    let status = proc.terminationStatus
    let outStr = String(data: outData, encoding: .utf8) ?? ""
    let errStr = String(data: errData, encoding: .utf8) ?? ""

    if status != 0 && !runnerLog.isEmpty {
        appendBoundedLog(path: runnerLog, text: "[ERROR] exit=\(status) stderr=\(errStr.prefix(800))")
    } else if !errStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !runnerLog.isEmpty {
        appendBoundedLog(path: runnerLog, text: "[WARN] stderr=\(errStr.prefix(800))")
    }

    if let rf = globalResultFile, !rf.isEmpty {
        if !outData.isEmpty {
            try? writeFileAtomicPrivate(path: rf, data: outData)
        } else {
            let fallback: [String: Any] = ["ok": status == 0, "exitCode": Int(status), "stderr": String(errStr.prefix(500))]
            if let fd = try? JSONSerialization.data(withJSONObject: fallback, options: [.sortedKeys]) {
                var payload = fd
                payload.append(Data("\n".utf8))
                try? writeFileAtomicPrivate(path: rf, data: payload)
            }
        }
    }
    if !outStr.isEmpty && flags["json"]?.lowercased() == "true" {
        FileHandle.standardOutput.write(outData)
    }
    exit(status)
}

let rawArgs = Array(CommandLine.arguments.dropFirst()).filter { !$0.hasPrefix("-psn_") }
guard let subcommand = rawArgs.first else {
    fail("missing_command", "Subcommand required: auth-status|request-auth|ensure-list|list|bind-anchor|upsert|set-completed|delete|run-sync", exitCode: EXIT_GUARD_ERR)
}
let flags = parseFlags(Array(rawArgs.dropFirst()))
if let rf = flags["result-file"], !rf.isEmpty {
    globalResultFile = rf
}

switch subcommand {
case "auth-status": cmdAuthStatus()
case "request-auth": cmdRequestAuth()
case "ensure-list": cmdEnsureList(flags: flags)
case "list": cmdList(flags: flags)
case "bind-anchor": cmdBindAnchor(flags: flags)
case "upsert": cmdUpsert(flags: flags)
case "set-completed": cmdSetCompleted(flags: flags)
case "delete": cmdDelete(flags: flags)
case "run-sync": cmdRunSync(flags: flags)
default:
    fail("unknown_command", "Unknown subcommand: \(subcommand)", exitCode: EXIT_GUARD_ERR)
}
