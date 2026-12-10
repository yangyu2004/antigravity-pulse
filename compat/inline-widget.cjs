// Self-contained main-world UI. Shadow DOM isolates styling from the host app.
module.exports = function installAgPulseInlineWidget() {
  if (window.__agPulseInlineInstalled) return;
  const report=(stage,details={})=>window.agPulseHost?.report?.({stage,...details});
  if (!document.documentElement) {
    document.addEventListener('DOMContentLoaded',installAgPulseInlineWidget,{once:true});
    return;
  }
  if (!window.agPulseHost) return;
  const localGet=key=>{try{return localStorage.getItem(key);}catch{return null;}};
  const localSet=(key,value)=>{try{localStorage.setItem(key,value);}catch{}};
  const language=window.__agPulseI18nFactory(localGet('ag-pulse-language'));
  const theme=window.__agPulseThemeFactory();
  const hostTranslator=window.__agPulseHostI18nFactory?window.__agPulseHostI18nFactory({enabled:language.language==='zh-CN'||language.language==='zh-TW',language:language.language}):null;
  const t=language.t;
  window.__agPulseInlineInstalled=true;
  report('boot',{hostFound:true});
  const ID='ag-pulse-status-bar';
  // Host-specific discovery stays outside the shared widget. The IDE has no
  // /c/<id> URL, and must never inherit the desktop's conversation fallback.
  const surface=window.__agPulseSurface;
  const setMarkup=(element,markup)=>{if(surface?.setMarkup)surface.setMarkup(element,markup);else element.innerHTML=markup;};
  let node=null,root=null,data=null,pending=false,cardName=null,hoverTimer=null,openTimer=null,warmUntil=0,lastConversation=null,lastFetch=0,lastExpiredRefresh=0,resizeObserver=null,groupMenu=null,themeController=null,changingCards=false;
  let todoFilter='active',todoGroupFilter='all',todoDraftPriority='normal',todoEditingId=null,todoBusy=false,todoError='',todoLastSig='',todoExtractTimer=null,todoHideTimer=null;
  const HOVER_DELAY=250,WARM_WINDOW=350,LEAVE_DELAY=120;
  const isWarm=()=>Boolean(cardName||Date.now()<warmUntil);
  let chosen=localGet('ag-pulse-group'),group=null;
  let refreshRequest=null,manualRequest=null,requestEpoch=0,disposed=false;
  let composer=null,layoutFrame=null;
  let usageDashboard=null,updateMenu=null;
  let densityFrame=null,densityMotion=null,densityProbe=null,compactProbe=null,lastDensityChangeAt=0,lastFitRowWidth=0;
  const densityMedia=matchMedia('(prefers-reduced-motion: reduce)');
  const densityEase='cubic-bezier(0.22, 1, 0.36, 1)';
  const EASE_SILKY='cubic-bezier(0.22, 1, 0.36, 1)';
  const EASE_EXPO='cubic-bezier(0.16, 1, 0.3, 1)';
  let cardMotion=null,groupMenuMotion=null,inlinePillObserver=null;
  const inlineCopiedTimers=new Map();
  const inlineNumericPrev=new Map();
  const inlinePills=new Map();
  function resetInlinePill(container){
    const st=container?inlinePills.get(container):null;
    if(st){cancelAnimationFrame(st.raf);st.ready=false;}
  }
  function syncInlinePill(container,activeSelector,immediate=false){
    if(!container||container.hidden)return;
    let st=inlinePills.get(container);
    if(!st){
      const el=document.createElement('span');
      el.className='sliding-pill';
      el.setAttribute('aria-hidden','true');
      st={el,ready:false,x:0,y:0,w:0,h:0,raf:0};
      inlinePills.set(container,st);
    }
    const {el}=st;
    if(el.parentElement!==container){el.dataset.ready='false';container.prepend(el);}
    const active=container.querySelector(activeSelector);
    if(!active||!(container.offsetWidth>0)||!(active.offsetWidth>0)){
      el.style.opacity='0';st.ready=false;delete container.dataset.pillReady;return;
    }
    const x=active.offsetLeft,y=active.offsetTop,w=active.offsetWidth,h=active.offsetHeight;
    const snap=immediate||!st.ready||densityMedia.matches;
    cancelAnimationFrame(st.raf);
    if(snap){
      el.dataset.ready='false';
      el.style.width=`${w}px`;el.style.height=`${h}px`;
      el.style.transform=`translate3d(${x}px,${y}px,0)`;
      el.style.opacity='1';
      st.x=x;st.y=y;st.w=w;st.h=h;st.ready=true;
      container.dataset.pillReady='true';
      if(!densityMedia.matches)st.raf=requestAnimationFrame(()=>{el.dataset.ready='true';});
      return;
    }
    if(el.dataset.ready!=='true'){
      el.style.width=`${st.w}px`;el.style.height=`${st.h}px`;
      el.style.transform=`translate3d(${st.x}px,${st.y}px,0)`;
      el.style.opacity='1';
      container.dataset.pillReady='true';
      void el.offsetWidth;
      el.dataset.ready='true';
    }
    if(st.x!==x||st.y!==y||st.w!==w||st.h!==h||el.style.opacity!=='1'){
      el.style.width=`${w}px`;el.style.height=`${h}px`;
      el.style.transform=`translate3d(${x}px,${y}px,0)`;
      el.style.opacity='1';
      st.x=x;st.y=y;st.w=w;st.h=h;
    }
    container.dataset.pillReady='true';
  }
  function syncVisibleCardPills(immediate=false){
    if(!root||!cardName)return;
    if(cardName==='todos'){
      syncInlinePill(root.querySelector('.todo-tabs'),'[data-todo-filter][aria-pressed="true"]',immediate);
      syncInlinePill($('todo-group-bar'),'[data-todo-group][aria-pressed="true"]',immediate);
    }else if(cardName==='context'){
      syncInlinePill(root.querySelector('.language-options'),'[data-language-choice][aria-pressed="true"]',immediate);
    }
  }
  function morphInlineBtn(btn,nextText,{lockWidth=true}={}) {
    if(!btn)return;
    const next=String(nextText);
    if(btn.textContent===next)return;
    if(lockWidth&&btn.offsetWidth>0){
      const prevMin=parseFloat(btn.style.minWidth)||0;
      btn.style.minWidth=`${Math.max(prevMin,Math.ceil(btn.getBoundingClientRect().width))}px`;
    }
    btn.textContent=next;
    if(!densityMedia.matches&&typeof btn.animate==='function'&&btn.offsetWidth>0){
      btn.animate([{transform:'scale(0.88)',filter:'blur(2px)',opacity:.45},{transform:'scale(1)',filter:'blur(0px)',opacity:1}],{duration:150,easing:EASE_SILKY});
    }
  }
  let guideReady=false,guideDismissed=false,guideOpened=false,guideSaving=false,guideError=false,usageGuideDismissed=false;
  function syncGuide(value){if(value?.languageGuideDismissed===true)guideDismissed=true;if(value?.usageGuideDismissed===true){usageGuideDismissed=true;usageDashboard?.syncGuideDismissed();}}
  const preferences=language.connectPreferences({
    read:async()=>{const value=await window.agPulseHost.getPreferences();syncGuide(value);return value;},
    write:async input=>{const value=await window.agPulseHost.setPreferences(input);syncGuide(value);return value;},
    cache:value=>localSet('ag-pulse-language',value),changed:()=>{if(root){localize();render();tick();position();}},
  });
  void preferences.ready.then(()=>{if(disposed)return;guideReady=!preferences.error;scheduleLayout();});
  const icon=(name)=>({speed:'<path d="M3 12a6 6 0 1 1 10 0M8 9l3-4"/>',cache:'<ellipse cx="8" cy="4" rx="5" ry="2"/><path d="M3 4v8c0 2 10 2 10 0V4M3 8c0 2 10 2 10 0"/>',five:'<circle cx="8" cy="8" r="5.6"/><path d="M8 4.7v3.6l2.3 1.4"/>',week:'<rect x="2.5" y="3.5" width="11" height="10" rx="2"/><path d="M5 2v3m6-3v3M3 7h10"/>',todo:'<rect x="2.5" y="2.5" width="11" height="11" rx="2.2"/><path d="M5.2 8.2l1.9 1.9 3.7-3.9"/>',copy:'<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.6"/><path d="M10.5 5.5V4.1c0-.9-.7-1.6-1.6-1.6H4.1c-.9 0-1.6.7-1.6 1.6v4.8c0 .9.7 1.6 1.6 1.6h1.4"/>',check:'<path d="M3.5 8.5l3 3 6-6"/>'}[name]);
  const svg=name=>`<svg viewBox="0 0 16 16" aria-hidden="true">${name==='context'?'<circle cx="8" cy="8" r="5.6"/><path d="M8 2.4V8l4.8 2.8"/>':icon(name)}</svg>`;
  const pct=n=>typeof n==='number'&&Number.isFinite(n)?`${(n*100).toFixed(1)}%`:'—';
  const rate=n=>typeof n==='number'&&Number.isFinite(n)?n.toLocaleString('en-US',{maximumFractionDigits:1,minimumFractionDigits:1}):'—';
  const count=n=>typeof n==='number'&&Number.isFinite(n)?n.toLocaleString('en-US'):'—';
  const compact=n=>typeof n!=='number'||!Number.isFinite(n)?'—':n>=1e9?`${(n/1e9).toFixed(1).replace(/\.0$/,'')}B`:n>=1e6?`${(n/1e6).toFixed(1).replace(/\.0$/,'')}M`:n>=1e3?`${(n/1e3).toFixed(1).replace(/\.0$/,'')}K`:String(n);
  const seconds=language.elapsed;
  const timer=(at,compact=false)=>language.countdown(at,Date.now(),compact);
  const date=language.resetDate;
  const label=g=>/gemini/i.test(g?.name||'')?'Gemini':/claude|gpt/i.test(g?.name||'')?'Claude / GPT':g?.name||t('group');
  const $=id=>root?.getElementById(id);
  const text=(id,value)=>{const e=$(id);if(e&&e.textContent!==String(value))e.textContent=String(value);};
  const metricText=(id,value)=>{
    const e=$(id),next=String(value);
    if(!e)return;
    const prev=inlineNumericPrev.get(id);
    if(e.textContent!==next)e.textContent=next;
    inlineNumericPrev.set(id,next);
    if(prev!==undefined&&prev!==next&&prev!=='—'&&next!=='—'&&!densityMedia.matches&&node?.dataset.motion!=='density'&&typeof e.animate==='function'&&e.offsetWidth>0){
      e.animate([{transform:'translateY(2px)',opacity:.72},{transform:'translateY(0)',opacity:1}],{duration:150,easing:EASE_SILKY});
    }
  };
  const attribute=(element,name,value)=>{if(!element)return;if(value===null){if(element.hasAttribute(name))element.removeAttribute(name);}else if(element.getAttribute(name)!==String(value))element.setAttribute(name,String(value));};
  const style=(element,name,value)=>{if(element&&element.style&&element.style.getPropertyValue(name)!==value)element.style.setProperty(name,value);};
  const hidden=(element,value)=>{if(element&&element.hidden!==value)element.hidden=value;};
  const GUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const visibleHostElement=element=>element.isConnected&&!element.closest('[hidden],[inert]')&&element.getClientRects().length>0&&getComputedStyle(element).visibility!=='hidden';
  const sidebarOwners=new WeakMap();
  const conversationId=()=>{
    if(surface)return surface.conversationId(composer);
    const anchor=composer?.box||composer?.row;
    if(!anchor?.isConnected)return null;
    const readId=element=>{const id=element.getAttribute('data-cascade-id');return GUID.test(id||'')?id.toLowerCase():null;};
    // Full View encloses its input in the conversation owner. The auxiliary
    // subagent tab instead puts the owner on a sibling message area. Search
    // only siblings of this input's ancestor path, never other panes or the
    // transcript. A small wrapper around the message area does not change its
    // ownership; missing/ambiguous/over-budget evidence fails closed.
    const paneBoundary='aside,[role="tabpanel"],[data-aux-pane-open],[data-pane-id]';
    let budget=96,otherComposer=false;
    const markersIn=(scope,branch)=>{
      const markers=[],stack=[];let evidence=false;
      if(scope.childElementCount-1>budget)return {markers,evidence,limited:true};
      for(const element of scope.children)if(element!==branch)stack.push({element,depth:0});
      while(stack.length){
        if(--budget<0)return {markers,evidence,limited:true};
        const {element,depth}=stack.pop();
        if(element.matches('[data-testid="subagent-tab-conversation"],[data-testid="side-question-tab-conversation"]')){evidence=true;if(visibleHostElement(element))markers.push(element);continue;}
        if(element===node||element.closest('[hidden],[inert]'))continue;
        const css=getComputedStyle(element);if(css.display==='none'||css.visibility==='hidden')continue;
        if(element.matches(paneBoundary+', [data-testid="conversation-view"]'))continue;
        if(element.matches('[data-testid="agent-input-box"]')){if(visibleHostElement(element))otherComposer=true;continue;}
        if(element.matches('script,style,template,svg'))continue;
        if((element.childElementCount&&depth>=8)||element.childElementCount+stack.length>budget)return {markers,evidence,limited:true};
        for(const child of element.children)stack.push({element:child,depth:depth+1});
      }
      return {markers,evidence,limited:false};
    };
    const previous=sidebarOwners.get(anchor);
    if(previous&&!previous.contains(anchor))sidebarOwners.delete(anchor);
    let branch=null,hops=0;
    for(let scope=anchor;scope&&scope!==document.body&&scope!==document.documentElement;branch=scope,scope=scope.parentElement){
      if(++hops>32)return null;
      // The host may reuse the old sidebar content root for Full View.
      if(scope.matches('[data-testid="conversation-view"]'))return readId(scope);
      if(scope===anchor&&scope.hasAttribute('data-cascade-id'))return readId(scope);
      const inSideQuestion=Boolean(anchor?.closest('[data-testid="side-question-tab-content"],[data-testid="side-question-tab-composer"]'));
      if(branch&&(composer.kind==='subagent'||inSideQuestion)){
        const {markers,evidence,limited}=markersIn(scope,branch);
        if(limited)return null;
        if(evidence){
          if(!otherComposer)sidebarOwners.set(anchor,scope);
          return !otherComposer&&markers.length===1?readId(markers[0]):null;
        }
      }
      if(sidebarOwners.get(anchor)===scope)return null;
      if(scope.hasAttribute('data-cascade-id'))return readId(scope);
      if(scope.matches(paneBoundary))return null;
    }
    const id=location.pathname.match(/\/c\/([0-9a-f-]{36})/i)?.[1];
    return GUID.test(id||'')?id.toLowerCase():null;
  };
  function clearInlineChatCards(){
    for(const el of document.querySelectorAll('.ag-pulse-inline-chat-host'))el.remove();
  }
  function syncConversation(){
    const id=conversationId();
    if(id===lastConversation)return false;
    lastConversation=id;
    requestEpoch++;pending=false;refreshRequest=null;lastFetch=0;
    stopDensityMotion();densityFrame=null;densityProbe=null;compactProbe=null;
    manualRequest=null;refreshBusy(false);clearInlineChatCards();
    const prevTodos=data?.todos;
    data={connection:'offline',groups:[],speed:null,...(prevTodos!==undefined?{todos:prevTodos}:{})};group=null;
    if(cardName&&cardName!=='todos')hide();
    // Navigation has its own refresh budget. A request from the old composer
    // must neither block the new route nor reset its polling clock on arrival.
    queueMicrotask(()=>{if(!disposed)refresh(true);});return true;
  }
  function syncHostLocalization(){
    if(!hostTranslator)return;
    const isZh=language.language==='zh-CN'||language.language==='zh-TW';
    const allowed=data?.hostLocalization!==false;
    hostTranslator.setConfig({enabled:Boolean(isZh&&allowed),language:language.language});
  }
  function localize(){
    syncHostLocalization();
    if(!root)return;
    attribute(node,'lang',language.language);
    for(const e of root.querySelectorAll('[data-i18n]')){if(e.id==='todo-extract-btn'&&todoExtractTimer)continue;const value=t(e.dataset.i18n);if(e.textContent!==value)e.textContent=value;}
    for(const e of root.querySelectorAll('[data-i18n-aria]'))attribute(e,'aria-label',t(e.dataset.i18nAria));
    for(const e of root.querySelectorAll('[data-i18n-aria][title]'))attribute(e,'title',t(e.dataset.i18nAria));
    for(const e of root.querySelectorAll('[data-i18n-placeholder]'))attribute(e,'placeholder',t(e.dataset.i18nPlaceholder));
    for(const button of root.querySelectorAll('[data-language-choice]')){attribute(button,'aria-pressed',button.dataset.languageChoice===language.language);attribute(button,'data-save-failed',preferences.error);attribute(button,'title',preferences.error?t('languageSaveFailed'):button.textContent);}
    syncVisibleCardPills(false);
    text('language-save-note',preferences.error?t('languageSaveFailed'):'');
    const zh=language.language==='zh-CN',tw=language.language==='zh-TW';
    text('usage-today-label',tw?'今日用量':(zh?'今日用量':'Today'));text('usage-month-label',tw?'本月用量':(zh?'本月用量':'This month'));
    text('usage-open-label',tw?'檢視用量統計':(zh?'查看用量统计':'View token usage'));updateMenu?.localize();
    syncDraftPriorityButton();
    renderTodos(data?.todos,false);
    updateGuide();
  }
  function stopDensityMotion(){
    const motion=densityMotion;densityMotion=null;
    if(!motion)return;
    for(const animation of motion.animations)animation.cancel();
    motion.stage.remove();delete node?.dataset.motion;
  }
  function densitySnapshot(previous){
    const pieces=new Map();
    for(const chip of root.querySelectorAll('.bar .chip'))for(const element of chip.children){
      if(!element.getClientRects().length)continue;
      const style=getComputedStyle(element);
      pieces.set(element,{rect:element.getBoundingClientRect(),opacity:1,font:style.font,color:style.color,icon:element.matches('svg,.context-ring')});
    }
    // Read interrupted copies before changing density. Reading them after the
    // final flex layout moves their parent would bake that shift into the new
    // start position and produce a visible jump on reversal.
    if(previous&&densityMotion)for(const [element,visual]of densityMotion.pieces){
      const piece=pieces.get(element)||densityMotion.sources.get(element);
      if(piece)pieces.set(element,{...piece,rect:visual.getBoundingClientRect(),opacity:Number(getComputedStyle(visual).opacity)});
    }
    return {pieces,rect:node.getBoundingClientRect(),model:composer.model,modelRect:previous?.model===composer.model?previous.modelRect:composer.model?.getBoundingClientRect(),row:composer.row};
  }
  function densityBounds(next){
    const row=next.row.getBoundingClientRect(),target=next.rect;
    let left=Math.max(row.left,composer.anchor?.getBoundingClientRect().right||0),right=Math.min(row.right,innerWidth);
    for(const control of document.querySelectorAll('button,[role="button"],a[href],input,select')){
      if(control===next.model||next.model?.contains(control)||control.contains(next.model)||control.closest?.('[data-testid^="holiday-"]'))continue;
      const r=control.getBoundingClientRect();
      if(r.width<=0||r.height<=0||Math.min(target.bottom,r.bottom)-Math.max(target.top,r.top)<=1)continue;
      if(control.closest('[hidden],[inert]')||getComputedStyle(control).visibility==='hidden')continue;
      if(!next.row.parentElement.contains(control)){
        if(Math.min(right,r.right)-Math.max(left,r.left)<=0)continue;
        const x=(Math.max(left,r.left)+Math.min(right,r.right))/2,y=(Math.max(target.top,r.top)+Math.min(target.bottom,r.bottom))/2;
        const hit=document.elementFromPoint(x,y);
        if(hit!==control&&!control.contains(hit))continue;
      }
      if(r.right<=target.left+1)left=Math.max(left,r.right);
      else if(r.left>=target.right-1)right=Math.min(right,r.left);
      else return null;
    }
    return right-left>=target.width-2?{left,right}:null;
  }
  function clipDensityMotion(next){
    if(!densityMotion)return;
    const bounds=densityBounds(next);
    if(!bounds){stopDensityMotion();return;}
    // The ribbon follows its parent 1:1 while dragging. Keep its existing
    // compositor animation and clock; only crop to current safe host bounds.
    const stage=densityMotion.stage,r=stage.getBoundingClientRect();
    stage.style.clipPath=`inset(0px ${Math.max(0,r.right-bounds.right)}px 0px ${Math.max(0,bounds.left-r.left)}px)`;
  }
  function animateDensity(previous,next){
    // A narrow composer gives its space straight back to native controls. Only
    // inert visual copies move; the real icons immediately have safe hit boxes.
    // Copies share a clipped ribbon with the model selector's reveal, never the
    // send/mic/add controls. Neither flex widths nor host styles are animated.
    const interrupted=densityMotion;
    const modelOpacity=next.model?getComputedStyle(next.model).opacity:'1';
    stopDensityMotion();
    if(!Element.prototype.animate)return;
    const bounds=densityBounds(next);if(!bounds)return;
    const {left,right}=bounds,target=next.rect;
    const reduce=densityMedia.matches,duration=reduce?120:240;
    const stage=document.createElement('div');stage.className='density-stage';stage.inert=true;stage.setAttribute('aria-hidden','true');
    stage.style.cssText=`left:${left-target.left}px;top:0;width:${right-left}px;height:${target.height}px`;
    root.append(stage);
    const motion={stage,animations:[],pieces:new Map(),sources:new Map([...previous.pieces,...next.pieces])};densityMotion=motion;node.dataset.motion='density';
    const play=(element,frames,options={})=>{const animation=element.animate(frames,{duration,easing:densityEase,...options});motion.animations.push(animation);return animation;};
    for(const element of new Set([...previous.pieces.keys(),...next.pieces.keys()])){
      const from=previous.pieces.get(element),to=next.pieces.get(element),piece=to||from;
      const visual=element.cloneNode(true),end=to?.rect||from.rect;
      for(const part of [visual,...visual.querySelectorAll('*')])for(const attribute of [...part.attributes])if(attribute.name==='id'||attribute.name.startsWith('data-')||attribute.name.startsWith('aria-'))part.removeAttribute(attribute.name);
      const endX=Math.max(left,Math.min(right-end.width,end.left)),endY=end.top-target.top;
      visual.classList.add('density-piece');visual.style.cssText+=`;position:absolute;left:${endX-left}px;top:${endY}px;width:${end.width}px;height:${end.height}px;font:${piece.font};color:${piece.color};margin:0;pointer-events:none;display:block`;
      stage.append(visual);motion.pieces.set(element,visual);
      const start=from?.rect||end;
      const startX=Math.max(left,Math.min(right-start.width,start.left));
      const dx=reduce?0:startX-endX,dy=reduce?0:start.top-end.top;
      const startOpacity=from?.opacity??0,endOpacity=to?1:0;
      play(visual,[{transform:`translate(${dx}px,${dy}px)`,opacity:startOpacity},{transform:'translate(0,0)',opacity:endOpacity}],{fill:'both',...(piece.icon?{}:{duration:to?duration:80})});
      if(to)play(element,[{opacity:0},{opacity:0}],{fill:'both'});
    }
    // The host model name often goes from a caret to a full label as space is
    // returned. Let the outgoing labels leave before revealing that name.
    if(next.model&&previous.model===next.model&&(Math.abs(next.modelRect.width-previous.modelRect.width)>8||interrupted&&Number(modelOpacity)<.999)){
      play(next.model,[{opacity:interrupted?modelOpacity:0},{opacity:1}],{delay:reduce||interrupted?0:100,duration:reduce?120:interrupted?240:140,fill:'backwards'});
    }
    const finish=play(stage,[{opacity:1},{opacity:1}]);
    finish.onfinish=()=>{if(densityMotion===motion){stopDensityMotion();position();}};
  }
  function fit(){
    if(!node?.isConnected)return;
    // A modal owns input while open. Composer collision scans behind its
    // backdrop cannot improve its layout and can hide its hosting strip.
    if(usageDashboard?.isOpen){stopDensityMotion();return;}
    reserveNativeSpace();
    const bar=root.querySelector('.bar'),oldDensity=node.dataset.density,oldReady=node.dataset.layout==='ready';
    let previous=densityFrame;
    if(['compact','narrow','context-only'].some(c=>node.classList.contains(c)))node.classList.remove('compact','narrow','context-only');
    // Flex shrink alone does not constrain nowrap children or protect controls
    // positioned outside the flex flow (e.g. Agent Manager window buttons).
    const fits=()=>{
      const rect=node.getBoundingClientRect(),row=composer.row.getBoundingClientRect();
      const intersects=other=>Math.min(rect.right,other.right)-Math.max(rect.left,other.left)>1&&Math.min(rect.bottom,other.bottom)-Math.max(rect.top,other.top)>1;
      if(bar.scrollWidth>bar.clientWidth+2||rect.width<=0||rect.left< -1||rect.right>innerWidth+1||rect.top< -1||rect.bottom>innerHeight+1||rect.left<row.left-1||rect.right>row.right+1)return false;
      if(!nativeComfortable())return false;
      if(composer.kind==='subagent'&&intersects(composer.anchor.getBoundingClientRect()))return false;
      for(const control of document.querySelectorAll('button,[role="button"],a[href],input,select,[contenteditable="true"]')){
        if(control.closest?.('[data-testid^="holiday-"]'))continue;
        const other=control.getBoundingClientRect();
        if(other.width<=0||other.height<=0||!intersects(other))continue;
        if(control.closest('[hidden],[inert]')||getComputedStyle(control).visibility==='hidden')continue;
        // Scrolling messages can put clipped/covered links underneath the
        // fixed composer. Their rectangles alone are not a visible collision.
        // Always reserve local actions; other controls must actually paint at
        // the intersection (e.g. a floating jump-to-bottom button).
        if(composer.row.parentElement.contains(control))return false;
        const left=Math.max(rect.left,other.left),right=Math.min(rect.right,other.right),top=Math.max(rect.top,other.top),bottom=Math.min(rect.bottom,other.bottom);
        for(const [x,y]of [[(left+right)/2,(top+bottom)/2],[left+.5,top+.5],[right-.5,top+.5],[left+.5,bottom-.5],[right-.5,bottom-.5]]){
          const hit=document.elementFromPoint(x,y);
          if(hit===control||control.contains(hit))return false;
        }
      }
      return true;
    };
    let safe=false;
    const rowWidth=composer.row.getBoundingClientRect().width;
    const rowResized=Math.abs(rowWidth-lastFitRowWidth)>=12;
    if(rowResized)lastFitRowWidth=rowWidth;
    const probeKey=()=>node.style.cssText.replace(/--pulse-native-room:[^;]+;?/g,'')+'|'+language.language+'|'+lastConversation+'|'+(composer.model?.textContent||'')+'|'+($('todo-chip')?.hidden?'0':'1')+'|'+$('dot').className+'|'+getComputedStyle(composer.row).gap+'|'+Array.from(composer.row.querySelectorAll('button,[role="button"],a[href],input,select')).filter(c=>c!==composer.model&&!c.contains(composer.model)).map(c=>Math.round(c.getBoundingClientRect().width)).join(',');
    const key=probeKey();
    const canUpgrade=probe=>!probe||rowWidth>=probe.width+12||(key!==probe.key&&(rowResized||Date.now()-lastDensityChangeAt>1200));
    const oldCompact=node.dataset.compact==='labels';
    const fitCompactOrIcons=(capturePrev)=>{
      node.dataset.compact='labels';
      if(fits()){compactProbe={key,width:rowWidth};densityProbe=null;return true;}
      if(capturePrev)previous=densitySnapshot(previous);
      delete node.dataset.compact;
      node.classList.add('icons-only');
      const ok=fits();
      compactProbe=null;
      densityProbe={key,width:rowWidth};
      return ok;
    };
    if(oldDensity==='icons'){
      // Twelve pixels of recovery headroom prevents threshold chatter. Shrinking
      // or scrolling in icon mode never toggles back to full just to measure it.
      if(canUpgrade(densityProbe)){
        previous=densitySnapshot(previous);node.classList.remove('icons-only');delete node.dataset.compact;safe=fits();
        if(safe){densityProbe=null;compactProbe=null;}
        else safe=fitCompactOrIcons(false);
      }else{
        safe=fits();
      }
    }else{
      if(oldCompact&&!canUpgrade(compactProbe)){
        safe=fits();
        if(!safe){
          previous=densitySnapshot(previous);delete node.dataset.compact;node.classList.add('icons-only');safe=fits();
          compactProbe=null;densityProbe={key,width:rowWidth};
        }
      }else{
        delete node.dataset.compact;safe=fits();
        if(safe)compactProbe=null;
        else safe=fitCompactOrIcons(true);
      }
    }
    const nextDensity=node.classList.contains('icons-only')?'icons':'full';
    const nextCompact=node.dataset.compact==='labels';
    if(nextDensity!==oldDensity||nextCompact!==oldCompact)lastDensityChangeAt=Date.now();
    node.dataset.density=nextDensity;
    const state=safe?'ready':'blocked';
    if(node.dataset.layout!==state){node.dataset.layout=state;node.inert=!safe;if(!safe)hide();}
    const changed=safe&&oldReady&&previous?.row===composer.row&&oldDensity!==node.dataset.density;
    const next=changed?densitySnapshot():{rect:node.getBoundingClientRect(),model:composer.model,modelRect:composer.model?.getBoundingClientRect(),row:composer.row};
    if(changed)animateDensity(previous,next);
    else if(!safe||previous?.row!==composer.row||previous?.model!==composer.model)stopDensityMotion();
    else if(densityMotion)clipDensityMotion(next);
    densityFrame=next;
    updateGuide();
  }
  function badgeTextRects(badge){
    if(!badge?.isConnected)return [];
    const walker=document.createTreeWalker(badge,NodeFilter.SHOW_TEXT),range=document.createRange(),rects=[];
    for(let text=walker.nextNode();text;text=walker.nextNode()){
      if(!text.textContent.trim()||text.parentElement?.closest('svg,[hidden],[inert]')||getComputedStyle(text.parentElement).visibility==='hidden')continue;
      range.selectNodeContents(text);rects.push(...range.getClientRects());
    }
    return rects.filter(r=>r.width>0&&r.height>0);
  }
  function captureNative(found){
    const branch=found.branch,r=branch.getBoundingClientRect();
    const baseline={height:r.height,icons:Array.from(branch.querySelectorAll('svg')).map(icon=>({icon,width:icon.getBoundingClientRect().width})),reserve:0};
    if(found.kind==='ide')baseline.reserve=surface.nativeReserve(found);
    if(found.kind==='subagent'){
      const badge=found.anchor,style=getComputedStyle(badge);
      // Summed glyph fragments recover intrinsic text width even if the host
      // is already wrapping the badge when we first attach.
      const textWidth=badgeTextRects(badge).reduce((sum,rect)=>sum+rect.width,0);
      const iconWidth=badge.querySelector('svg')?.getBoundingClientRect().width||0;
      const natural=textWidth+Math.max(iconWidth,12)+(parseFloat(style.columnGap)||0)+(parseFloat(style.paddingLeft)||0)+(parseFloat(style.paddingRight)||0);
      baseline.reserve=Math.ceil(Math.max(badge.getBoundingClientRect().width,natural)+badge.getBoundingClientRect().left-r.left+(parseFloat(getComputedStyle(branch).paddingRight)||0));
    }
    return baseline;
  }
  function modelTruncated(){
    if(composer.kind!=='main'||!composer.model)return false;
    if(node?.style.flex==='0 0 auto')return composer.branch.getBoundingClientRect().width<Math.min(64,composer.model.scrollWidth);
    const atMaxCap=element=>{
      for(let cur=element;cur&&cur!==composer.row;cur=cur.parentElement){
        const max=parseFloat(getComputedStyle(cur).maxWidth);
        if(Number.isFinite(max)&&cur.getBoundingClientRect().width>=max-1)return true;
      }
      return false;
    };
    for(const element of [composer.branch,composer.model,...composer.model.querySelectorAll('*')]){
      if(!visibleHostElement(element))continue;
      if(element.scrollWidth>element.clientWidth+1&&!atMaxCap(element))return true;
    }
    return false;
  }
  function nativeComfortable(){
    const baseline=composer.native;
    if(!baseline)return true;
    if(composer.branch.getBoundingClientRect().height>baseline.height+1)return false;
    if(baseline.icons.some(({icon,width})=>icon.isConnected&&icon.getBoundingClientRect().width<width-.5))return false;
    if(composer.kind==='main'&&modelTruncated())return false;
    if(composer.kind==='ide'&&composer.branch.getBoundingClientRect().width<baseline.reserve-1)return false;
    if(composer.kind==='subagent'){
      if(composer.branch.getBoundingClientRect().width<baseline.reserve-1)return false;
      const lines=new Set(badgeTextRects(composer.anchor).map(r=>Math.round(r.top)));
      if(lines.size>1)return false;
    }
    return true;
  }
  function reserveNativeSpace(){
    if(!['subagent','ide'].includes(composer.kind)){if(node.style.getPropertyValue('--pulse-native-room'))node.style.removeProperty('--pulse-native-room');if(node.classList.contains('native-no-room'))node.classList.remove('native-no-room');return;}
    const row=composer.row,style=getComputedStyle(row),siblings=Array.from(row.children).filter(e=>e!==node&&e!==composer.branch&&e.getClientRects().length);
    const room=row.clientWidth-(parseFloat(style.paddingLeft)||0)-(parseFloat(style.paddingRight)||0)-composer.native.reserve-siblings.reduce((sum,e)=>{const s=getComputedStyle(e);return sum+e.getBoundingClientRect().width+(parseFloat(s.marginLeft)||0)+(parseFloat(s.marginRight)||0);},0)-(parseFloat(style.columnGap)||0)*(siblings.length+1)-10;
    const width=`${Math.max(0,Math.floor(room))}px`;if(node.style.getPropertyValue('--pulse-native-room')!==width)node.style.setProperty('--pulse-native-room',width);
    // A hidden ribbon must release its flex space as well as its hit targets.
    // The budget is independent of our own rectangle, so it recovers directly
    // when the sidebar is closed, without probing the native badge each frame.
    node.classList.toggle('native-no-room',room<76);
  }
  function scheduleLayout(){
    if(disposed||layoutFrame!==null)return;
    layoutFrame=requestAnimationFrame(()=>{layoutFrame=null;if(disposed)return;mount();fit();position();});
  }
  function observeComposer(){
    resizeObserver?.disconnect();
    resizeObserver??=new ResizeObserver(scheduleLayout);
    for(const element of new Set([composer.row,composer.row.parentElement,composer.branch,composer.editor]))resizeObserver.observe(element);
  }
  function composerLayout({row,editor,branch}){
    // Containment alone can join an app header and a distant message editor.
    // Accept only a horizontal, normal-flow action row local to that editor.
    const style=getComputedStyle(row);
    if(!['flex','inline-flex'].includes(style.display)||style.flexDirection!=='row'||['absolute','fixed'].includes(style.position)||row.closest('header,[role="banner"]'))return false;
    if(['absolute','fixed'].includes(getComputedStyle(branch).position))return false;
    const r=row.getBoundingClientRect(),e=editor.getBoundingClientRect(),p=row.parentElement.getBoundingClientRect();
    const gap=Math.max(0,r.top-e.bottom,e.top-r.bottom);
    const overlap=Math.min(r.bottom,e.bottom)-Math.max(r.top,e.top);
    return r.width>0&&r.height>0&&e.width>0&&e.height>0&&gap<=48&&overlap<=2&&Math.min(r.right,e.right)>Math.max(r.left,e.left)&&p.height<=e.height+r.height+96;
  }
  function closeGroup(){groupMenuMotion?.cancel();groupMenuMotion=null;for(const e of root?.querySelectorAll('.group-menu')||[])e.hidden=true;for(const e of root?.querySelectorAll('.group-trigger')||[])e.setAttribute('aria-expanded','false');groupMenu=null;}
  // Pointer clicks and dialog focus restoration leave buttons focused after
  // the pointer departs. Only keyboard-visible focus keeps a card engaged.
  // The explicit first-use action moves focus into language choices. Keep
  // that guided destination available until the user chooses or leaves it.
  const cardEngaged=()=>Boolean(root?.activeElement?.matches(':focus-visible')||(guideOpened&&!guideDismissed&&cardName==='context'&&root?.activeElement?.matches('[data-language-choice]'))||groupMenu||node?.matches(':hover')||root?.querySelector('.card:not([hidden]):hover'));
  function cardVisibility(element,visible){
    if(visible){hidden(element,false);if(element.hasAttribute('popover')&&!element.matches(':popover-open'))element.showPopover();}
    else {if(element.hasAttribute('popover')&&element.matches(':popover-open'))element.hidePopover();hidden(element,true);}
  }
  function hide({keepWarm=false}={}){
    clearTimeout(openTimer);openTimer=null;
    clearTimeout(hoverTimer);hoverTimer=null;
    clearTimeout(todoHideTimer);todoHideTimer=null;
    cardMotion?.cancel();cardMotion=null;
    if(!keepWarm)warmUntil=0;
    changingCards=true;
    try{closeGroup();cardName=null;for(const e of root?.querySelectorAll('[data-card]')||[])e.setAttribute('aria-expanded','false');for(const e of root?.querySelectorAll('.card')||[])cardVisibility(e,false);}
    finally{changingCards=false;}
    updateGuide();
  }
  function show(name){
    if(disposed||!node?.isConnected||changingCards||usageDashboard?.isOpen||node.dataset.layout==='blocked')return;
    const prevCard=cardName;
    if(cardName!==name)closeGroup();
    clearTimeout(hoverTimer);hoverTimer=null;
    clearTimeout(openTimer);openTimer=null;
    clearTimeout(todoHideTimer);todoHideTimer=null;
    if(name==='todos'&&Date.now()-lastFetch>250)void refresh(true);
    cardName=name;warmUntil=0;
    if(prevCard!==name){
      if(name==='todos'){resetInlinePill(root.querySelector('.todo-tabs'));resetInlinePill($('todo-group-bar'));}
      if(name==='context')resetInlinePill(root.querySelector('.language-options'));
    }
    for(const e of root.querySelectorAll('[data-card]'))e.setAttribute('aria-expanded',String(e.dataset.card===name));
    changingCards=true;
    try{for(const e of root.querySelectorAll('.card'))cardVisibility(e,e.id===`${name}-card`);}
    finally{changingCards=false;}
    updateGuide();
    position();
    syncVisibleCardPills(true);
    if(prevCard!==name&&!densityMedia.matches){
      const activeCard=$(`${name}-card`);
      if(activeCard&&typeof activeCard.animate==='function'){
        cardMotion?.cancel();
        const dy=activeCard.dataset.side==='below'?-6:6;
        cardMotion=activeCard.animate(
          prevCard
            ?[{opacity:.72,transform:`scale(0.98) translateY(${dy*.5}px)`},{opacity:1,transform:'scale(1) translateY(0)'}]
            :[{opacity:0,transform:`scale(0.96) translateY(${dy}px)`},{opacity:1,transform:'scale(1) translateY(0)'}],
          {duration:prevCard?160:200,easing:EASE_EXPO}
        );
      }
    }
    requestAnimationFrame(()=>{position();syncVisibleCardPills(true);});
  }
  function hoverChip(name){
    clearTimeout(hoverTimer);
    if(isWarm()){
      clearTimeout(openTimer);openTimer=null;
      show(name);
    }else{
      clearTimeout(openTimer);
      const anchor=node,chip=root?.querySelector(`[data-card="${name}"]`),editor=composer?.editor,conversation=conversationId();
      openTimer=setTimeout(()=>{
        openTimer=null;
        // A host route/composer replacement can detach the chip without a
        // pointerleave. Never show a stale or disconnected top-layer popover.
        if(disposed||node!==anchor||!anchor?.isConnected||!chip?.isConnected||!chip.matches(':hover')||composer?.editor!==editor||conversationId()!==conversation)return;
        show(name);
      },HOVER_DELAY);
    }
  }
  function leaveChip(){
    clearTimeout(openTimer);openTimer=null;
  }
  function scheduleHide(){
    clearTimeout(openTimer);openTimer=null;
    clearTimeout(hoverTimer);
    // Measure the warm window from pointer departure, not the later hide.
    if(cardName)warmUntil=Date.now()+WARM_WINDOW;
    hoverTimer=setTimeout(()=>{hoverTimer=null;if(!cardEngaged())hide({keepWarm:true});},LEAVE_DELAY);
  }
  function position(){
    positionGuide();
    if(!cardName)return;
    const button=root.querySelector(`[data-card="${cardName}"]`),card=$(`${cardName}-card`),rect=button.getBoundingClientRect();
    const width=cardName==='todos'?Math.min(368,window.innerWidth-24):Math.min(310,window.innerWidth-24);style(card,'width',`${width}px`);
    const roomAbove=rect.top-21,roomBelow=window.innerHeight-rect.bottom-21;
    style(card,'overflow-y','auto');
    style(card,'left',`${Math.min(window.innerWidth-width-12,Math.max(12,rect.left+rect.width/2-width/2))}px`);
    // scrollHeight includes clipped content. Expanding maxHeight to measure it
    // on every poll used to reset scrollTop and then shrink the card again.
    const height=card.scrollHeight+card.offsetHeight-card.clientHeight;
    const useAbove=height<=roomAbove || roomAbove>=roomBelow;
    style(card,'max-height',`${Math.max(80,useAbove?roomAbove:roomBelow)}px`);
    style(card,'top',`${Math.max(12,useAbove?rect.top-card.offsetHeight-9:rect.bottom+9)}px`);
    attribute(card,'data-side',useAbove?'above':'below');
    style(card,'transform-origin',useAbove?'bottom center':'top center');
  }
  function positionGuide(){
    const tip=$('language-guide'),button=root?.querySelector('[data-card="context"]');
    if(!tip||tip.hidden||!button)return;
    const rect=button.getBoundingClientRect(),width=Math.min(244,innerWidth-24);
    style(tip,'width',`${width}px`);
    const left=Math.max(12,Math.min(innerWidth-width-12,rect.left+rect.width/2-width/2));
    style(tip,'left',`${left}px`);
    style(tip,'--guide-anchor',`${Math.max(16,Math.min(width-16,rect.left+rect.width/2-left))}px`);
    const above=rect.top-22,below=innerHeight-rect.bottom-22,height=tip.scrollHeight+tip.offsetHeight-tip.clientHeight,useAbove=height<=above||above>=below;
    style(tip,'max-height',`${Math.max(80,useAbove?above:below)}px`);
    style(tip,'top',`${Math.max(12,useAbove?rect.top-tip.offsetHeight-10:rect.bottom+10)}px`);
    attribute(tip,'data-side',useAbove?'above':'below');
  }
  function updateGuide(){
    const tip=$('language-guide');if(!tip)return;
    const tw=language.language==='zh-TW',hint=tip.querySelector('#guide-open span[lang]');
    const heading=tip.querySelector('.guide-heading strong span'),headingText=tw?'/ 語言':'/ 语言',hintText=tw?'在上下文詳細資料中切換語言':'在上下文详情中切换语言';
    if(heading.textContent!==headingText)heading.textContent=headingText;
    attribute(hint,'lang',tw?'zh-TW':'zh-CN');if(hint.textContent!==hintText)hint.textContent=hintText;
    attribute($('guide-close'),'aria-label',tw?'Dismiss language tip / 關閉語言提示':'Dismiss language tip / 关闭语言提示');
    const visible=!disposed&&guideReady&&!guideDismissed&&!guideOpened&&!cardName&&node?.isConnected&&['main','ide'].includes(composer?.kind)&&node.dataset.layout==='ready'&&node.style.visibility!=='hidden';
    const entering=visible&&tip.hidden;
    cardVisibility(tip,visible);
    const button=root?.querySelector('[data-card="context"]');
    if(button){if(visible)button.setAttribute('aria-describedby','language-guide');else button.removeAttribute('aria-describedby');}
    text('guide-save-note',guideError?(tw?'Could not save. Please retry. / 未能儲存，請重試。':'Could not save. Please retry. / 未能保存，请重试。'):'');
    $('guide-close').disabled=guideSaving;
    positionGuide();
    if(entering&&!densityMedia.matches&&typeof tip.animate==='function')tip.animate([{opacity:0,transform:`scale(0.96) translateY(${tip.dataset.side==='above'?'6':'-6'}px)`},{opacity:1,transform:'scale(1) translateY(0)'}],{duration:200,easing:EASE_EXPO});
  }
  async function dismissGuide(){
    if(guideSaving)return;guideSaving=true;guideError=false;updateGuide();
    try{const value=await window.agPulseHost.setPreferences({languageGuideDismissed:true});if(value?.languageGuideDismissed!==true||value.error)throw new Error('Guide not saved');syncGuide(value);preferences.sync(value);}
    catch{guideError=true;}
    finally{guideSaving=false;updateGuide();}
  }
  const CANCEL_LABEL_RE=/^(?:cancel|stop)(?:\b|\s|$)|^(?:取消|停止)/i;
  function findComposer(){
    if(surface)return surface.findComposer(composer);
    const visible=visibleHostElement;
    const semanticEditors=Array.from(document.querySelectorAll('[role="combobox"][contenteditable="true"],[role="textbox"][contenteditable="true"]')).filter(visible);
    const editors=Array.from(new Set([...semanticEditors,...Array.from(document.querySelectorAll('[aria-label="Message input"],[aria-label="消息输入框"],[aria-label="訊息輸入框"]')).filter(visible)]));
    const stableModels=Array.from(document.querySelectorAll('[data-testid="model-selector-trigger"]')).filter(visible);
    const models=stableModels.length?stableModels:Array.from(document.querySelectorAll('button[role="combobox"][aria-haspopup],button[aria-label^="Select model"],button[aria-label^="选择模型"],button[aria-label^="選擇模型"]')).filter(visible);
    const pairs=[];
    const ownsEditor=(element,editor)=>element.closest('[data-testid="agent-input-box"]')===editor.closest('[data-testid="agent-input-box"]');
    for(const model of models)for(const editor of editors){
      if(!ownsEditor(model,editor))continue;
      let row=model.parentElement,distance=1;
      // The toolbar branch and editable branch meet at their nearest common
      // composer ancestor. Action-button labels and generation state are irrelevant.
      while(row?.parentElement&&!row.parentElement.contains(editor)&&row.parentElement!==document.body&&row.parentElement!==document.documentElement){row=row.parentElement;distance++;}
      if(!row||row===document.body||row.contains(editor)||!row.parentElement?.contains(editor)||[document.body,document.documentElement].includes(row.parentElement))continue;
      for(let element=editor;element&&element!==row.parentElement;element=element.parentElement)distance++;
      let branch=model;while(branch.parentElement!==row)branch=branch.parentElement;
      const pair={editor,model,row,branch,box:editor.closest('[data-testid="agent-input-box"]'),distance,kind:'main'};
      if(composerLayout(pair))pairs.push(pair);
    }
    // Subagents have a static identity badge instead of a model selector.
    // Use only a bounded, stable host input box with a semantic send control;
    // never use the auxiliary pane's arbitrary comboboxes as an anchor.
    for(const editor of editors){
      const box=editor.closest('[data-testid="agent-input-box"]');
      if(!box||!visible(box))continue;
      const owned=e=>e.closest('[data-testid="agent-input-box"]')===box;
      const activeEditors=Array.from(box.querySelectorAll('[contenteditable="true"]')).filter(e=>owned(e)&&visible(e));
      if(!activeEditors.includes(editor)||activeEditors.length!==1)continue;
      if(Array.from(box.querySelectorAll('[data-testid="model-selector-trigger"]')).some(e=>owned(e)&&visible(e)))continue;
      const controls=Array.from(box.querySelectorAll('[data-testid="input-send-button"],[data-testid="send-button"],[data-tooltip-id*="send-button"],[data-testid="input-stop-button"],[data-testid="input-cancel-button"],[data-testid="stop-button"],[data-testid="cancel-button"],button[aria-label]'))
        .filter(e=>owned(e)&&visible(e)&&(e.hasAttribute('data-testid')&&/^(?:input-)?(send|stop|cancel)-button$/.test(e.dataset.testid)||e.getAttribute('data-tooltip-id')?.includes('send-button')||CANCEL_LABEL_RE.test(e.getAttribute('aria-label')||'')));
      for(const send of controls){
        let row=send.parentElement,distance=1;
        while(row?.parentElement&&row.parentElement!==box&&!row.parentElement.contains(editor)){row=row.parentElement;distance++;}
        if(!row||row.contains(editor)||!row.parentElement?.contains(editor)||!box.contains(row))continue;
        // The smallest static icon+text badge is structural evidence, even
        // without title/span. Icon-only controls and ambiguous badges fail closed.
        const interactive='button,a,input,select,[contenteditable="true"],[role="button"],[role="combobox"],[aria-haspopup]';
        const candidates=Array.from(row.querySelectorAll('*')).filter(e=>owned(e)&&visible(e)&&e.id!==ID&&!e.closest('#'+ID)&&e.querySelector('svg')&&badgeTextRects(e).length&&!e.contains(send)&&!send.contains(e)&&!e.matches(interactive)&&!e.closest(interactive)&&!e.querySelector(interactive));
        const anchors=candidates.filter(e=>!candidates.some(other=>other!==e&&e.contains(other)));
        if(anchors.length!==1)continue;
        const anchor=anchors[0];let branch=anchor;while(branch.parentElement!==row)branch=branch.parentElement;
        if(branch.contains(send))continue;
        for(let element=editor;element&&element!==row.parentElement;element=element.parentElement)distance++;
        const pair={editor,model:null,row,branch,anchor,box,distance,kind:'subagent'};
        if(composerLayout(pair)&&!pairs.some(p=>p.editor===editor&&p.row===row&&p.branch===branch))pairs.push(pair);
      }
    }
    pairs.sort((a,b)=>a.distance-b.distance);
    if(!pairs.length)return null;
    const focused=pairs.filter(pair=>pair.editor===document.activeElement||pair.editor.contains(document.activeElement));
    if(focused.length===1)return focused[0];
    const retained=pairs.filter(pair=>pair.branch===composer?.branch&&pair.editor===composer?.editor);
    if(retained.length===1)return retained[0];
    // Equally plausible visible composers must not place the strip arbitrarily.
    const closest=pairs.filter(pair=>pair.distance===pairs[0].distance);
    if(closest.length===1)return closest[0];
    return closest.find(pair=>pair.editor===document.activeElement)||closest.find(pair=>pair.branch===composer?.branch&&pair.editor===composer?.editor)||null;
  }
  function mount(){
    if(disposed)return;
    // A replaced instance's delayed preferences/observer callback must never
    // resurrect it. Also remove identifiable leftovers from older runtimes
    // before measuring the native toolbar or attaching this instance's host.
    for(const orphan of document.querySelectorAll('[id="'+ID+'"]')){
      if(orphan!==node&&['speed','cache','context'].every(name=>orphan.shadowRoot?.querySelector('.bar .chip[data-card="'+name+'"]')))orphan.remove();
    }
    // Account usage does not belong to a composer lifecycle. Keep its frame
    // during reflows and park the host if the app replaces the input subtree.
    // Normal discovery reattaches the strip after the user closes the modal.
    if(usageDashboard?.isOpen&&node){
      if(!node.isConnected||!node.getClientRects().length){node.dataset.layout='blocked';document.body.append(node);usageDashboard.restoreModal();}
      return;
    }
    const found=findComposer();
    if(!found){
      stopDensityMotion();densityFrame=null;densityProbe=null;compactProbe=null;composer=null;resizeObserver?.disconnect();
      if(node){
        clearTimeout(todoExtractTimer);todoExtractTimer=null;
        for(const tid of inlineCopiedTimers.values())clearTimeout(tid);inlineCopiedTimers.clear();
        inlinePillObserver?.disconnect();inlinePillObserver=null;inlinePills.clear();
        hide();usageDashboard?.dispose();usageDashboard=null;updateMenu?.dispose();updateMenu=null;themeController?.dispose();themeController=null;
        node.remove();node=null;root=null;
        // A disposed dialog cannot be reused with its old strip/listeners.
        // Invalidate this mount's pending requests and rebuild on discovery.
        requestEpoch++;pending=false;refreshRequest=null;manualRequest=null;lastFetch=0;
      }
      return;
    }
    const prevBranch=composer?.branch;
    found.native=composer?.branch===found.branch&&composer?.anchor===found.anchor?composer.native:captureNative(found);
    if(found.kind==='ide')found.native.reserve=surface.nativeReserve(found);
    composer=found;
    if(syncConversation())render();
    const {editor,model,row,branch}=found;
    if(node)node.dataset.scope=found.kind;
    clearInlineChatCards();
    if(node?.isConnected&&node.parentElement===row&&(node.previousElementSibling===branch||prevBranch===branch))return;
    if(node){stopDensityMotion();densityFrame=null;densityProbe=null;compactProbe=null;hide();row.insertBefore(node,branch.nextSibling);observeComposer();themeController?.dispose();themeController=theme.attach(node,{embedded:true});if(data?.theme)themeController.setHostTheme(data.theme);fit();position();return;}
    const prevNode=node;
    todoLastSig='';todoEditingId=null;clearTimeout(todoExtractTimer);todoExtractTimer=null;clearTimeout(todoHideTimer);todoHideTimer=null;
    const nextNode=document.createElement('div');nextNode.id=ID;
    nextNode.dataset.scope=found.kind;
    nextNode.style.cssText='display:flex;align-items:center;flex:0 1 auto;min-width:0;max-width:min(100%,var(--pulse-native-room,100%));height:28px;margin:0 5px;position:relative;';
    const nextRoot=nextNode.attachShadow({mode:'open'});
    setMarkup(nextRoot,`<style>${theme.shadowCss()}
      :host{--pulse-ease-silky:cubic-bezier(0.22,1,0.36,1);--pulse-ease-expo:cubic-bezier(0.16,1,0.3,1);--pulse-ease-press:cubic-bezier(0.2,0,0,1);color-scheme:var(--pulse-scheme);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;color:var(--pulse-foreground);font-size:11px}*{box-sizing:border-box}[hidden]{display:none!important}button,select,input{font:inherit}button{cursor:pointer;-webkit-tap-highlight-color:transparent}svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round;flex:none}button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--pulse-accent);outline-offset:1px}
      .sliding-pill{position:absolute;left:0;top:0;z-index:0;pointer-events:none;opacity:0;will-change:transform,width,height;transition:transform 220ms var(--pulse-ease-expo),width 220ms var(--pulse-ease-expo),height 220ms var(--pulse-ease-expo),opacity 160ms var(--pulse-ease-silky)}.sliding-pill:not([data-ready=true]){transition:none!important}
      .bar{display:flex;justify-content:flex-start;width:100%;align-items:center;gap:7px;min-height:28px;padding:2px 0}.chip{display:flex;align-items:center;gap:6px;color:var(--pulse-chip);background:none;border:0;border-radius:5px;padding:3px 6px;white-space:nowrap;line-height:18px;font-variant-numeric:tabular-nums;transition:background-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}.chip:hover,.chip[aria-expanded=true]{background:var(--pulse-hover);color:var(--pulse-hover-text)}.chip:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}.chip strong{font-weight:500;font-variant-numeric:tabular-nums}.dim{color:var(--pulse-muted);font-variant-numeric:tabular-nums}.countdown{font-size:10px;font-variant-numeric:tabular-nums}.dot{width:4px;height:4px;background:var(--pulse-dot);border-radius:50%;flex:none;transition:background-color 180ms var(--pulse-ease-silky)}.dot.live{background:var(--pulse-success)}.dot.stale{background:var(--pulse-warning)}.group{color:var(--pulse-muted);font-size:10px;margin-right:1px}.card{position:fixed;inset:auto;margin:0;z-index:2147483000;padding:13px 14px 11px;border-radius:13px;background:linear-gradient(145deg,var(--pulse-card),var(--pulse-card-end));box-shadow:0 8px 32px var(--pulse-shadow);border:1px solid var(--pulse-border);color:var(--pulse-foreground);font-size:12px;overscroll-behavior:contain}.card::backdrop{background:transparent;pointer-events:none}.card[hidden]{display:none}dl>[hidden]{display:none}.heading{display:flex;align-items:center;justify-content:space-between;padding-bottom:10px;margin-bottom:9px;border-bottom:1px solid var(--pulse-separator);font-weight:600}.heading span{display:flex;align-items:center;gap:7px}.tag{font-size:10px;font-weight:400;color:var(--pulse-muted);font-variant-numeric:tabular-nums}dl{margin:0}dl div{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin:8px 0}dt{color:var(--pulse-label);font-size:11px;font-variant-numeric:tabular-nums}dd{margin:0;font-size:11px;font-variant-numeric:tabular-nums;text-align:right}.emphasis dd{font-weight:600;color:var(--pulse-emphasis)}.footnote{font-size:10px;color:var(--pulse-subtle);line-height:1.6;margin:10px 0 0;font-variant-numeric:tabular-nums}.balance{display:flex;align-items:baseline;gap:8px;margin:12px 0}.balance strong{font-size:27px;font-weight:550;letter-spacing:-.6px;font-variant-numeric:tabular-nums}.balance span{color:var(--pulse-muted);font-size:11px}.track{height:4px;border-radius:3px;background:var(--pulse-track);margin:12px 0 14px;overflow:hidden}.track i{height:100%;display:block;background:var(--pulse-accent);width:0;transition:width 220ms var(--pulse-ease-silky),background-color 180ms var(--pulse-ease-silky)}select{color:var(--pulse-control-text);background:var(--pulse-control);border:0;border-radius:4px;font-size:10px;padding:3px 5px;max-width:120px}.toolbar{display:flex;align-items:center;gap:7px}.refresh{color:var(--pulse-muted);border:0;border-radius:5px;background:transparent;padding:3px;font-size:14px;transition:color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}.refresh:hover{color:var(--pulse-foreground);background:var(--pulse-hover)}.refresh:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}.reset{color:var(--pulse-emphasis);font-variant-numeric:tabular-nums}.rounds,.group,.dot.live{display:none}.chip[hidden]{display:none}.toolbar{position:relative}.group-trigger{color:var(--pulse-control-text);background:var(--pulse-control);border:0;border-radius:5px;font-size:10px;padding:4px 7px;white-space:nowrap;transition:background-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}.group-trigger:hover{background:var(--pulse-hover);color:var(--pulse-foreground)}.group-trigger:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}.group-menu{position:absolute;top:calc(100% + 5px);right:22px;min-width:132px;padding:4px;background:var(--pulse-menu);border:1px solid var(--pulse-border);border-radius:7px;box-shadow:0 6px 20px var(--pulse-shadow);z-index:10;transform-origin:top right}.group-menu[hidden]{display:none}.group-menu button{display:block;width:100%;padding:7px 9px;border:0;border-radius:4px;background:none;color:var(--pulse-foreground);text-align:left;white-space:nowrap;transition:background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}.group-menu button:hover,.group-menu button[aria-selected=true]{background:var(--pulse-selected)}.group-menu button:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}.chip{padding:2px 4px;font-size:10px;gap:4px;min-width:0}.bar{gap:3px}.language-button{border:0;background:none;color:var(--pulse-muted);border-radius:4px;font-size:9px;padding:3px 4px;margin-left:auto;cursor:pointer;flex:none}.language-button:hover{color:var(--pulse-hover-text);background:var(--pulse-hover)}:host(.compact) .countdown{display:none}:host(.narrow) .cache-total{display:none}:host(.narrow) [data-card="cache"] .dim{display:none}:host(.narrow) .chip svg{display:none}:host(.narrow) .chip{padding:2px 3px;font-size:9px}:host(.narrow) .bar{gap:0}

    :host([data-layout=blocked]){visibility:hidden!important;pointer-events:none!important}.bar{overflow:clip;min-width:0;max-width:100%}
    :host(.native-no-room){flex:0 0 0px!important;width:0!important;max-width:0!important;margin:0!important}
    .density-stage{position:absolute;overflow:clip;pointer-events:none;user-select:none}.density-piece{pointer-events:none!important}
    .scope-note{margin:0 0 10px;color:var(--pulse-muted);font-size:10px}:host([data-scope=main]) .scope-note,:host([data-scope=ide]) .scope-note{display:none}
    .language-button[data-save-failed=true]{color:var(--pulse-warning);text-decoration:underline dotted}.context-ring{display:inline-block;flex:none;width:12px;height:12px;border-radius:50%;background:conic-gradient(var(--pulse-ring) var(--used-angle,0deg),var(--pulse-ring-track) 0);mask:radial-gradient(circle,transparent 43%,#000 47%)}:host(.narrow) .context-label{display:none}
    #rate-note{white-space:pre-line;font-size:11px;line-height:1.65}
    .footnote[hidden]{display:none}
    #transcript-details{margin-top:12px;border-top:1px solid var(--pulse-separator);padding-top:10px}#transcript-details summary{cursor:pointer;font-size:11px;color:var(--pulse-label);transition:color 160ms var(--pulse-ease-silky)}#transcript-details summary:hover{color:var(--pulse-foreground)}#transcript-total{float:right;margin-left:8px;font-variant-numeric:tabular-nums;color:var(--pulse-foreground);font-size:10px}
    .bar{gap:6px}.chip{font-size:11px;gap:5px;padding:3px 5px}.context-card>strong{font-size:16px;font-variant-numeric:tabular-nums}.context-card>p{margin:8px 0;font-variant-numeric:tabular-nums}.quota-heading{margin-top:14px;padding-top:12px;border-top:1px solid var(--pulse-separator)}.quota-title{display:flex;align-items:center;gap:6px;font-size:11px}.quota-title>span:first-child{display:flex;align-items:center;gap:6px;margin-right:auto}.quota-title strong{font-variant-numeric:tabular-nums;font-size:13px}.quota-section+.quota-section{border-top:1px solid var(--pulse-separator);margin-top:12px;padding-top:12px}.quota-section .track{margin:8px 0}.quota-section .footnote{margin-top:6px}.quota-section dl div{margin:6px 0}.context-label{white-space:nowrap}
    :host([data-compact=labels]) .bar{gap:4px}:host([data-compact=labels]) .chip{padding:2px 4px;font-size:10.5px;gap:4px}:host([data-compact=labels]) .cache-total,:host([data-compact=labels]) .context-label,:host([data-compact=labels]) .todo-label{display:none}
    :host(.icons-only) .bar{gap:2px}:host(.icons-only) .chip{flex:0 0 24px;width:24px;min-width:24px;height:24px;padding:0;gap:0;justify-content:center}:host(.icons-only) .chip>:not(svg):not(.context-ring){display:none}:host(.icons-only) .bar>.language-button,:host(.icons-only) .bar>.dot{display:none}:host(.icons-only) .chip svg{display:block}.card-language{display:flex;align-items:center;justify-content:space-between;margin-top:10px;padding-top:8px;border-top:1px solid var(--pulse-separator);font-size:10px;color:var(--pulse-muted)}
    .usage-entry{margin-top:10px;padding-top:10px;border-top:1px solid var(--pulse-separator)}.usage-summary{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px}.usage-summary>div{padding:6px 8px;border-radius:7px;background:var(--pulse-control);border:1px solid var(--pulse-separator);display:flex;flex-direction:column;gap:2px}.usage-summary .usage-label{font-size:9.5px;color:var(--pulse-muted)}.usage-summary strong{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums}.usage-unit{font-size:9.5px;color:var(--pulse-muted);font-weight:400;margin-left:3px}#open-usage{width:100%;display:flex;align-items:center;justify-content:space-between;padding:6px 9px;border-radius:7px;border:1px solid var(--pulse-border);background:var(--pulse-control);color:var(--pulse-foreground);font-size:10.5px;font-weight:500;cursor:pointer;transition:background-color 160ms var(--pulse-ease-silky),border-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}#open-usage:hover{background:var(--pulse-hover)}#open-usage:active{transform:scale(.985);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}.quota-details{margin-top:12px;padding-top:11px;border-top:1px solid var(--pulse-separator)}
    .refresh{display:inline-grid;place-items:center}.refresh[aria-busy=true]{color:var(--pulse-emphasis);cursor:wait}.refresh[aria-busy=true] svg{animation:pulse-refresh-spin 1s linear infinite;transform-origin:center}
    @keyframes pulse-refresh-spin{to{transform:rotate(360deg)}}
    .todo-chip.has-high strong{color:var(--pulse-accent)}
    .todo-chip.all-done strong{color:var(--pulse-muted)}
    .todos-card{width:368px;max-width:calc(100vw - 24px);display:flex;flex-direction:column;gap:8px}
    .todos-card .heading{margin-bottom:0;padding-bottom:8px}
    .todo-close{background:transparent;border:0;color:var(--pulse-muted);cursor:pointer;font-size:12px;padding:2px 5px;border-radius:4px;line-height:1;transition:color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-close:hover{color:var(--pulse-foreground);background:var(--pulse-hover)}
    .todo-close:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-composer{display:flex;flex-direction:column;gap:5px}
    .todo-input-row{display:flex;align-items:center;gap:5px}
    .todo-input{flex:1;min-width:0;height:28px;padding:4px 8px;border-radius:6px;border:1px solid var(--pulse-border);background:var(--pulse-control);color:var(--pulse-foreground);font-size:11px;outline:none;transition:border-color 160ms var(--pulse-ease-silky)}
    .todo-input::placeholder{color:var(--pulse-muted)}
    .todo-input:focus{border-color:var(--pulse-accent)}
    .todo-sub-row{display:flex;align-items:center;gap:5px}
    .todo-group-input{flex:1;min-width:0;height:24px;padding:2px 7px;border-radius:5px;border:1px solid var(--pulse-separator);background:var(--pulse-control);color:var(--pulse-foreground);font-size:10px;outline:none;transition:border-color 160ms var(--pulse-ease-silky)}
    .todo-group-input::placeholder{color:var(--pulse-muted)}
    .todo-group-input:focus{border-color:var(--pulse-accent)}
    .todo-prio-toggle{height:24px;padding:0 7px;border-radius:5px;border:1px solid var(--pulse-separator);background:var(--pulse-control);color:var(--pulse-muted);font-size:10px;white-space:nowrap;flex:none;display:inline-flex;align-items:center;justify-content:center;transition:background-color 160ms var(--pulse-ease-silky),border-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-prio-toggle:hover{color:var(--pulse-foreground);background:var(--pulse-hover)}
    .todo-prio-toggle:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-prio-toggle[data-priority=high]{color:#f59e0b;border-color:rgba(245,158,11,0.45);background:rgba(245,158,11,0.12);font-weight:600}
    .todo-prio-toggle[data-priority=low]{opacity:.75}
    .todo-add-btn{height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--pulse-border);background:var(--pulse-hover);color:var(--pulse-foreground);font-size:11px;font-weight:500;white-space:nowrap;flex:none;transition:border-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-add-btn:hover:not(:disabled){border-color:var(--pulse-accent);color:var(--pulse-emphasis)}
    .todo-add-btn:active:not(:disabled){transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-add-btn:disabled{opacity:.5;cursor:wait}
    .todo-controls{display:flex;flex-direction:column;gap:5px}
    .todo-tabs{position:relative;isolation:isolate;display:flex;gap:3px;padding:2px;border-radius:7px;background:var(--pulse-control)}
    .todo-tabs>.sliding-pill{border-radius:5px;background:var(--pulse-hover);box-shadow:0 1px 2px var(--pulse-shadow)}
    .todo-tab{position:relative;z-index:1;flex:1;border:0;background:transparent;color:var(--pulse-muted);font-size:10px;padding:4px 6px;border-radius:5px;white-space:nowrap;font-variant-numeric:tabular-nums;transition:background-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-tab:hover{color:var(--pulse-foreground)}
    .todo-tab:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-tab[aria-pressed=true]{background:var(--pulse-hover);color:var(--pulse-foreground);font-weight:550;box-shadow:0 1px 2px var(--pulse-shadow)}
    .todo-tabs[data-pill-ready=true] .todo-tab[aria-pressed=true]{background:transparent;box-shadow:none}
    .todo-groups{position:relative;isolation:isolate;display:flex;flex-wrap:wrap;gap:4px}
    .todo-groups>.sliding-pill{border-radius:999px;background:var(--pulse-hover);border:1px solid var(--pulse-accent)}
    .todo-group-pill{position:relative;z-index:1;border:1px solid var(--pulse-separator);background:transparent;color:var(--pulse-muted);font-size:9.5px;padding:2px 7px;border-radius:999px;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;transition:color 160ms var(--pulse-ease-silky),border-color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-group-pill:hover{color:var(--pulse-foreground);border-color:var(--pulse-border)}
    .todo-group-pill:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-group-pill[aria-pressed=true]{background:var(--pulse-hover);color:var(--pulse-foreground);border-color:var(--pulse-accent)}
    .todo-groups[data-pill-ready=true] .todo-group-pill[aria-pressed=true]{background:transparent;border-color:transparent}
    .todo-list{display:flex;flex-direction:column;gap:4px;max-height:240px;overflow-y:auto;overscroll-behavior:contain;padding-right:2px}
    .todo-empty{padding:16px 10px;text-align:center;color:var(--pulse-muted);font-size:11px;line-height:1.5;border:1px dashed var(--pulse-separator);border-radius:8px}
    .todo-item{display:flex;align-items:flex-start;gap:7px;padding:6px 7px;border-radius:7px;background:color-mix(in srgb,var(--pulse-control) 55%,transparent);border:1px solid transparent;transition:border-color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),opacity 160ms var(--pulse-ease-silky)}
    .todo-item:hover{border-color:var(--pulse-separator);background:var(--pulse-control)}
    .todo-item.overdue{border-color:color-mix(in srgb,var(--pulse-danger,#ef4444) 50%,transparent);background:color-mix(in srgb,var(--pulse-danger,#ef4444) 8%,var(--pulse-control))}
    .todo-item.done{opacity:.68}
    .todo-chip.has-overdue{color:var(--pulse-danger,#ef4444)!important}
    .todo-chip.has-overdue strong{color:var(--pulse-danger,#ef4444)!important}
    .todo-check{width:15px;height:15px;margin-top:1px;padding:0;border-radius:4px;border:1.5px solid var(--pulse-muted);background:transparent;display:inline-flex;align-items:center;justify-content:center;flex:none;color:transparent;transition:border-color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),color 150ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-check:hover{border-color:var(--pulse-accent)}
    .todo-check:active{transform:scale(.94);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-item.done .todo-check{border-color:var(--pulse-accent);background:var(--pulse-accent);color:#fff}
    .todo-check svg{width:10px;height:10px;stroke-width:2.2;transform:scale(.8);opacity:0;transition:transform 150ms var(--pulse-ease-silky),opacity 140ms var(--pulse-ease-silky)}
    .todo-item.done .todo-check svg{transform:scale(1);opacity:1}
    .todo-body{flex:1;min-width:0;display:flex;flex-direction:column;gap:3px}
    .todo-item-title{font-size:11.5px;line-height:1.35;color:var(--pulse-foreground);word-break:break-word;cursor:text;transition:color 160ms var(--pulse-ease-silky)}
    .todo-item.done .todo-item-title{text-decoration:line-through;color:var(--pulse-muted)}
    .todo-meta{display:flex;flex-wrap:wrap;align-items:center;gap:4px;font-size:9.5px;color:var(--pulse-muted);font-variant-numeric:tabular-nums}
    .todo-badge{padding:0 5px;border-radius:4px;line-height:15px;background:var(--pulse-hover);color:var(--pulse-muted);font-variant-numeric:tabular-nums}
    .todo-badge.overdue{background:color-mix(in srgb,var(--pulse-danger,#ef4444) 18%,transparent);color:var(--pulse-danger,#ef4444);font-weight:700}
    .todo-badge.today{background:color-mix(in srgb,var(--pulse-accent) 16%,transparent);color:var(--pulse-accent);font-weight:600}
    .todo-badge.high{background:rgba(245,158,11,0.16);color:#f59e0b;font-weight:600}
    .todo-badge.low{opacity:.75}
    .todo-badge.ai{background:color-mix(in srgb,var(--pulse-accent) 16%,transparent);color:var(--pulse-accent);font-weight:600}
    .todo-note{color:var(--pulse-muted);word-break:break-word;line-height:1.35;font-size:10px}
    .todo-item-actions{display:flex;align-items:center;gap:2px;flex:none;opacity:.55;transition:opacity 160ms var(--pulse-ease-silky)}
    .todo-item:hover .todo-item-actions,.todo-item:focus-within .todo-item-actions{opacity:1}
    .todo-icon-btn{border:0;background:transparent;color:var(--pulse-muted);width:20px;height:20px;min-width:20px;padding:0;border-radius:4px;display:inline-grid;place-items:center;font-size:11px;line-height:1;transition:background-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-icon-btn svg{width:11px;height:11px}
    .todo-icon-btn:hover{background:var(--pulse-hover);color:var(--pulse-foreground)}
    .todo-icon-btn:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-icon-btn.high{color:#f59e0b}
    .todo-icon-btn.danger:hover{color:var(--pulse-danger,#ef4444)}
    .todo-copy-btn>.morph-layer{grid-area:1/1;display:inline-grid;place-items:center;transition:transform 150ms var(--pulse-ease-silky),filter 150ms var(--pulse-ease-silky),opacity 150ms var(--pulse-ease-silky)}
    .todo-copy-btn>.morph-done{opacity:0;transform:scale(.88);filter:blur(2px);pointer-events:none;color:var(--pulse-success)}
    .todo-copy-btn[data-copied=true]>.morph-idle{opacity:0;transform:scale(.88);filter:blur(2px);pointer-events:none}
    .todo-copy-btn[data-copied=true]>.morph-done{opacity:1;transform:scale(1);filter:blur(0)}
    .todo-edit-box{flex:1;min-width:0;display:flex;flex-direction:column;gap:5px}
    .todo-edit-row{display:flex;gap:4px}
    .todo-edit-btn{height:22px;padding:0 8px;border-radius:5px;border:1px solid var(--pulse-border);background:var(--pulse-control);color:var(--pulse-foreground);font-size:10px;transition:background-color 160ms var(--pulse-ease-silky),border-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-edit-btn:hover{background:var(--pulse-hover)}
    .todo-edit-btn:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-edit-btn.primary{border-color:var(--pulse-accent);color:var(--pulse-emphasis)}
    .todo-error{font-size:10px;color:var(--pulse-warning);margin:0}
    .todo-footer{display:flex;align-items:center;justify-content:space-between;gap:8px;border-top:1px solid var(--pulse-separator);padding-top:7px}
    .todo-extract-btn{border:1px solid var(--pulse-border);background:var(--pulse-control);color:var(--pulse-foreground);border-radius:6px;padding:4px 8px;font-size:10px;font-weight:500;white-space:nowrap;display:inline-flex;align-items:center;justify-content:center;transition:border-color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-extract-btn:hover:not(:disabled){border-color:var(--pulse-accent);background:var(--pulse-hover)}
    .todo-extract-btn:active:not(:disabled){transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    .todo-clear-btn{border:0;background:transparent;color:var(--pulse-muted);font-size:10px;padding:3px 6px;border-radius:5px;white-space:nowrap;transition:color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
    .todo-clear-btn:hover{color:var(--pulse-foreground);background:var(--pulse-hover)}
    .todo-clear-btn:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
    @media print{.sliding-pill{display:none!important}.card,.todo-list{max-height:none!important;height:auto!important;overflow:visible!important;transition:none!important;animation:none!important}}
    @media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.todo-copy-btn>.morph-done,.todo-copy-btn[data-copied=true]>.morph-idle{filter:none!important;transform:none!important}button:active,#open-usage:active,.todo-check:active{transform:none!important}.refresh[aria-busy=true] svg{animation:none!important;opacity:.65}}
    </style><div class="bar" data-i18n-aria="strip" aria-label="Dashboard statistics">
      <span class="dot" id="dot" title="Connecting" hidden></span>
      <button class="chip" type="button" data-card="speed" data-i18n-aria="session" aria-controls="speed-card" aria-expanded="false">${svg('speed')}<strong id="tps">—</strong><span class="dim">tok/s</span></button>
      <button class="chip" type="button" data-card="cache" data-i18n-aria="cache" aria-controls="cache-card" aria-expanded="false">${svg('cache')}<strong id="cache-rate">—</strong><span class="dim cache-total" id="cache-total"></span></button>
      <button class="chip" type="button" data-card="context" data-i18n-aria="context" aria-controls="context-card" aria-expanded="false"><span class="context-ring" id="context-ring" aria-hidden="true"></span><strong id="context-percent">—</strong><span class="dim context-label" data-i18n="contextShort"></span></button>
      <button class="chip todo-chip" type="button" data-card="todos" data-i18n-aria="todoTitle" id="todo-chip" aria-controls="todos-card" aria-expanded="false" hidden>${svg('todo')}<strong id="todo-count">0</strong><span class="dim todo-label" data-i18n="todoChip">待办</span></button>
    </div>
    <section class="card" id="speed-card" role="region" data-i18n-aria="session" hidden>
      <div class="heading"><span>${svg('speed')}<span data-i18n="session"></span></span><div class="toolbar"><span class="tag" id="samples">—</span><button type="button" class="refresh" data-i18n-aria="refreshStats" title="Refresh"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg></button></div></div>
      <dl>
        <div><dt data-i18n="modelTime"></dt><dd id="model-time">—</dd></div>
        <div><dt data-i18n="toolTime"></dt><dd id="tool-time">—</dd></div>
        <div><dt data-i18n="ttft"></dt><dd id="ttft">—</dd></div>
        <div class="emphasis"><dt data-i18n="sessionTps"></dt><dd><span id="session-tps">—</span> tok/s</dd></div>
        <div><dt data-i18n="latest"></dt><dd id="latest-tps">—</dd></div>
        <div><dt data-i18n="tokens"></dt><dd id="tokens">—</dd></div>
      </dl>
      <p class="footnote" id="rate-note"></p>
    </section>
    <section class="card" id="cache-card" role="region" data-i18n-aria="cacheTitle" hidden>
      <div class="heading"><span>${svg('cache')}<span data-i18n="cacheTitle"></span></span><div class="toolbar"><span class="tag" id="cache-coverage">—</span><button type="button" class="refresh" data-i18n-aria="refreshStats" title="Refresh"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg></button></div></div>
      <dl>
        <div class="emphasis"><dt data-i18n="cacheRate"></dt><dd id="cache-detail-rate">—</dd></div>
        <div><dt data-i18n="cacheMiss"></dt><dd id="cache-miss">—</dd></div>
        <div><dt data-i18n="cacheRead"></dt><dd id="cache-read">—</dd></div>
        <div id="cache-write-row" hidden><dt data-i18n="cacheWrite"></dt><dd id="cache-write">—</dd></div>
        <div><dt data-i18n="cacheOutput"></dt><dd id="cache-output">—</dd></div>
        <div id="task-own-row" hidden><dt data-i18n="taskOwn"></dt><dd id="task-own">—</dd></div>
        <div id="task-subagents-row" hidden><dt id="task-subagents-label"></dt><dd id="task-subagents">—</dd></div>
      </dl>
      <p class="footnote" id="cache-note" hidden></p>
      <div class="usage-entry" id="usage-entry">
        <div class="usage-summary">
          <div><span class="usage-label" id="usage-today-label">今日用量</span><strong><span id="usage-today">—</span><span class="usage-unit">Token</span></strong></div>
          <div><span class="usage-label" id="usage-month-label">本月用量</span><strong><span id="usage-month">—</span><span class="usage-unit">Token</span></strong></div>
        </div>
        <button type="button" id="open-usage"><span id="usage-open-label">查看用量统计</span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9M8 4l4 4-4 4"/></svg></button>
      </div>
    </section>
    <section class="card context-card" id="context-card" role="region" data-i18n-aria="context" hidden>
      <div class="heading"><span>${svg('context')}<span data-i18n="context"></span></span><div class="toolbar"><button type="button" class="group-trigger" id="group-trigger" data-i18n-aria="selectGroup" aria-haspopup="listbox" aria-expanded="false">—</button><div class="group-menu" id="group-menu" role="listbox" hidden></div><button type="button" class="refresh" data-i18n-aria="refresh" title="Refresh"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg></button></div></div>
      <strong id="context-summary">—</strong>
      <p class="dim" id="context-tokens">—</p>
      <div class="track" role="progressbar" data-i18n-aria="context" id="context-track"><i id="context-fill"></i></div>
      <dl><div><dt data-i18n="contextModel"></dt><dd id="context-model">—</dd></div></dl>
      <div class="quota-details">
        <section class="quota-section" id="five-details" role="region" data-i18n-aria="five">
          <div class="quota-title"><span>${svg('five')}<span data-i18n="five"></span></span><strong id="five-balance">—</strong><span class="tag group-name">—</span></div>
          <div class="track" role="progressbar" data-i18n-aria="five" id="five-track"><i id="five-fill"></i></div>
          <dl><div><dt data-i18n="resetIn"></dt><dd class="reset" id="five-countdown">—</dd></div><div><dt data-i18n="resetTime"></dt><dd id="five-reset">—</dd></div></dl>
          <p class="footnote" id="five-note"></p>
        </section>
        <section class="quota-section" id="week-details" role="region" data-i18n-aria="week">
          <div class="quota-title"><span>${svg('week')}<span data-i18n="week"></span></span><strong id="week-balance">—</strong><span class="tag group-name">—</span></div>
          <div class="track" role="progressbar" data-i18n-aria="week" id="week-track"><i id="week-fill"></i></div>
          <dl><div><dt data-i18n="resetIn"></dt><dd class="reset" id="week-countdown">—</dd></div><div><dt data-i18n="resetTime"></dt><dd id="week-reset">—</dd></div></dl>
          <p class="footnote" id="week-note"></p>
        </section>
      </div>
    </section>
    <section class="card todos-card" id="todos-card" role="region" data-i18n-aria="todoTitle" aria-label="待办事项整理" hidden>
      <div class="heading">
        <span>${svg('todo')}<span data-i18n="todoTitle">待办事项整理</span></span>
        <div class="toolbar">
          <span class="tag" id="todo-summary">0</span>
          <button type="button" class="refresh" id="todo-refresh-btn" data-i18n-aria="todoRefresh" title="Refresh"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.8 6a5.1 5.1 0 1 0 .1 4M12.8 2.5V6H9.2"/></svg></button>
          <button type="button" class="todo-close" id="todo-close-btn" data-i18n-aria="todoClose" title="收起">✕</button>
        </div>
      </div>
      <div class="todo-composer">
        <div class="todo-input-row">
          <input type="text" class="todo-input" id="todo-input" maxlength="140" autocomplete="off" data-i18n-placeholder="todoPlaceholder" placeholder="输入待办事项，回车添加…"/>
          <button type="button" class="todo-add-btn" id="todo-add-btn" data-i18n="todoAdd">添加</button>
        </div>
        <div class="todo-sub-row">
          <input type="text" class="todo-group-input" id="todo-group-input" list="todo-group-datalist" maxlength="24" autocomplete="off" data-i18n-placeholder="todoGroupPlaceholder" placeholder="分组（可选）"/>
          <datalist id="todo-group-datalist"></datalist>
          <button type="button" class="todo-prio-toggle" id="todo-prio-btn" data-priority="normal">普通</button>
        </div>
      </div>
      <div class="todo-controls">
        <div class="todo-tabs" role="group">
          <button type="button" class="todo-tab" id="todo-tab-active" data-todo-filter="active" aria-pressed="true"></button>
          <button type="button" class="todo-tab" id="todo-tab-all" data-todo-filter="all" aria-pressed="false"></button>
          <button type="button" class="todo-tab" id="todo-tab-done" data-todo-filter="done" aria-pressed="false"></button>
        </div>
        <div class="todo-groups" id="todo-group-bar" hidden></div>
      </div>
      <p class="todo-error" id="todo-error" hidden></p>
      <div class="todo-list" id="todo-list"></div>
      <div class="todo-footer">
        <button type="button" class="todo-extract-btn" id="todo-extract-btn" data-i18n="todoExtract">✦ 整理当前对话</button>
        <button type="button" class="todo-clear-btn" id="todo-clear-done-btn" data-i18n="todoClearDone" hidden>清理已完成</button>
      </div>
    </section>`);
    resizeObserver?.disconnect();prevNode?.remove();node=nextNode;root=nextRoot;
    row.insertBefore(node,branch.nextSibling);
    for(const card of root.querySelectorAll('.card:not(#todos-card)')){const note=document.createElement('p');note.className='scope-note';note.dataset.i18n='subagentStats';card.querySelector('.heading')?.after(note);}
    const languageRow=document.createElement('div');languageRow.className='card-language';
    setMarkup(languageRow,'<span data-i18n="language"></span><div class="language-options" role="group" data-i18n-aria="language"><button type="button" class="language-button" id="card-language-en" data-language-choice="en">English</button><button type="button" class="language-button" id="card-language-zh" data-language-choice="zh-CN">简体中文</button><button type="button" class="language-button" id="card-language-zh-tw" data-language-choice="zh-TW">繁體中文</button></div>');
    $('context-card')?.append(languageRow);
    if(window.__agPulseUpdateFactory&&window.agPulseHost.updatePlugin)updateMenu=window.__agPulseUpdateFactory({root,row:languageRow,language,setMarkup,request:input=>window.agPulseHost.updatePlugin(input),onOpen:hide});
    const saveNote=document.createElement('p');saveNote.className='footnote';saveNote.id='language-save-note';languageRow.after(saveNote);
    const guide=document.createElement('section');guide.className='language-guide';guide.id='language-guide';guide.hidden=true;guide.setAttribute('role','region');guide.setAttribute('aria-label','Language / 語言 / 语言');
    setMarkup(guide,'<div class="guide-heading"><strong>Language <span>/ 语言</span></strong><button type="button" id="guide-close" aria-label="Dismiss language tip / 关闭语言提示" title="Dismiss / 关闭">×</button></div><button type="button" id="guide-open"><span><span>Switch in context details</span><span lang="zh-CN">在上下文详情中切换语言</span></span><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h9M8 4l4 4-4 4"/></svg></button><p class="footnote" id="guide-save-note"></p>');
    root.append(guide);
    const guideStyle=document.createElement('style');guideStyle.textContent=`
      .card-language{margin:10px 0 0;padding:8px 0 0;border-top:1px solid var(--pulse-separator);border-bottom:0;gap:8px;font-size:10px}
      .language-options{position:relative;isolation:isolate;display:flex;gap:2px;padding:2px;border-radius:6px;background:var(--pulse-control);flex:none}
      .language-options>.sliding-pill{border-radius:4px;background:var(--pulse-hover);box-shadow:0 1px 2px var(--pulse-shadow)}
      .language-options .language-button{position:relative;z-index:1;font-size:10px;padding:3px 6px;margin:0;border-radius:4px;color:var(--pulse-muted);line-height:16px;transition:background-color 160ms var(--pulse-ease-silky),color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
      .language-options .language-button[aria-pressed=true]{color:var(--pulse-foreground);background:var(--pulse-hover);box-shadow:0 1px 2px var(--pulse-shadow)}
      .language-options[data-pill-ready=true] .language-button[aria-pressed=true]{background:transparent;box-shadow:none}
      .language-options .language-button:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
      .language-guide{position:fixed;inset:auto;margin:0;padding:10px 12px;border:1px solid var(--pulse-border);border-radius:10px;background:var(--pulse-card);color:var(--pulse-foreground);box-shadow:0 4px 16px var(--pulse-shadow);font-size:11px;z-index:2147483000;overflow:visible}
      .language-guide[hidden]{display:none}.language-guide::backdrop{background:transparent;pointer-events:none}
      .language-guide::after{content:'';position:absolute;left:calc(var(--guide-anchor) - 4px);width:7px;height:7px;transform:rotate(45deg);background:var(--pulse-card);pointer-events:none}
      .language-guide[data-side=above]::after{bottom:-4px;border-right:1px solid var(--pulse-border);border-bottom:1px solid var(--pulse-border)}
      .language-guide[data-side=below]::after{top:-4px;border-left:1px solid var(--pulse-border);border-top:1px solid var(--pulse-border)}
      .guide-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:18px}
      .guide-heading strong{font-size:11px;font-weight:600}.guide-heading strong span{font-weight:400;color:var(--pulse-muted)}
      .language-guide button{border:0;background:transparent;color:var(--pulse-muted);border-radius:4px;cursor:pointer;font:inherit;transition:color 160ms var(--pulse-ease-silky),background-color 160ms var(--pulse-ease-silky),transform 180ms var(--pulse-ease-silky)}
      .language-guide button:hover{background:var(--pulse-hover);color:var(--pulse-foreground)}.language-guide button:active{transform:scale(.97);transition-duration:80ms;transition-timing-function:var(--pulse-ease-press)}
      #guide-close{font-size:15px;line-height:18px;width:20px;height:20px;margin:-3px -4px -3px 0;padding:0}
      #guide-open{display:flex;align-items:center;justify-content:space-between;gap:12px;text-align:left;width:calc(100% + 8px);margin:5px -4px -3px;padding:4px;line-height:16px}
      #guide-open>span{display:grid;gap:1px}#guide-open span[lang]{font-size:10px;color:var(--pulse-muted)}#guide-open svg{width:14px;height:14px;flex:none}
      #guide-save-note:empty,#language-save-note:empty{display:none}#guide-save-note,#language-save-note{color:var(--pulse-warning)}
    `;root.append(guideStyle);
    $('guide-close')?.addEventListener('click',()=>void dismissGuide());
    $('guide-open')?.addEventListener('click',()=>{guideOpened=true;show('context');});
    if(window.__agPulseUsageFactory){
      usageDashboard=window.__agPulseUsageFactory({
        root,language,setMarkup,hostLabel:composer?.kind==='ide'?'Antigravity IDE':'Antigravity',
        guideDismissed:usageGuideDismissed,
        onDismissGuide:async()=>{const v=await window.agPulseHost.setPreferences({usageGuideDismissed:true});syncGuide(v);preferences.sync(v);},
        onLanguage:choice=>preferences.choose(choice),
        onRefresh:()=>refreshManually(true),
      });
      $('open-usage')?.addEventListener('click',(e)=>{
        e.stopPropagation();
        const btn=e.currentTarget;
        hide();
        if(data?.usage)usageDashboard.open(data.usage,btn);
        void refresh(true,true).then(()=>{if(data?.usage&&!usageDashboard.isOpen)usageDashboard.open(data.usage,btn);});
      });
    }else{
      hidden($('usage-entry'),true);
    }
    // Escape ancestor stacking/paint contexts; ordinary z-index cannot do this.
    if(typeof HTMLElement.prototype.showPopover==='function')for(const card of root.querySelectorAll('.card'))card.setAttribute('popover','manual');
    if(typeof guide.showPopover==='function')guide.setAttribute('popover','manual');
    themeController=theme.attach(node,{embedded:true});
    report('mounted',{editorFound:true,composerFound:true});
    observeComposer();
    inlinePillObserver?.disconnect();
    inlinePillObserver=typeof ResizeObserver==='function'?new ResizeObserver(()=>syncVisibleCardPills(true)):null;
    for(const el of [root.querySelector('.todo-tabs'),$('todo-group-bar'),root.querySelector('.language-options')])if(el)inlinePillObserver?.observe(el);
    $('todo-close-btn')?.addEventListener('click',(e)=>{e.stopPropagation();todoEditingId=null;hide();});
    $('todo-add-btn')?.addEventListener('click',(e)=>{e.stopPropagation();void submitNewTodo();});
    $('todo-prio-btn')?.addEventListener('click',(e)=>{
      e.stopPropagation();
      todoDraftPriority=todoDraftPriority==='normal'?'high':(todoDraftPriority==='high'?'low':'normal');
      syncDraftPriorityButton(true);
    });
    for(const inp of [$('todo-input'),$('todo-group-input')]){
      inp?.addEventListener('keydown',(e)=>{
        if(e.key==='Enter'&&!e.isComposing){e.preventDefault();e.stopPropagation();void submitNewTodo();}
      });
    }
    for(const tab of root.querySelectorAll('[data-todo-filter]')){
      tab.addEventListener('click',(e)=>{
        e.stopPropagation();
        todoFilter=tab.dataset.todoFilter||'active';
        todoEditingId=null;
        renderTodos(data?.todos,true);
      });
    }
    $('todo-group-bar')?.addEventListener('click',(e)=>{
      const pill=e.target?.closest?.('[data-todo-group]');
      if(!pill)return;
      e.stopPropagation();
      todoGroupFilter=pill.dataset.todoGroup||'all';
      todoEditingId=null;
      renderTodos(data?.todos,true);
    });
    function transitionTodoEdit(id,nextEditingId){
      const esc=v=>typeof CSS!=='undefined'&&typeof CSS.escape==='function'?CSS.escape(v):String(v).replace(/"/g,'\\"');
      const prevEl=id?root?.querySelector(`.todo-item[data-todo-id="${esc(id)}"]`):null;
      const prevH=prevEl?.offsetHeight||0;
      todoEditingId=nextEditingId;
      renderTodos(data?.todos,true);
      if(!densityMedia.matches&&prevH>0&&id){
        const nextEl=root?.querySelector(`.todo-item[data-todo-id="${esc(id)}"]`);
        const nextH=nextEl?.offsetHeight||0;
        if(nextEl&&nextH>0&&Math.abs(nextH-prevH)>2&&typeof nextEl.animate==='function'){
          const prevOverflow=nextEl.style.overflow;
          nextEl.style.overflow='hidden';
          const anim=nextEl.animate([{height:`${prevH}px`},{height:`${nextH}px`}],{duration:190,easing:EASE_SILKY});
          const clear=()=>{nextEl.style.overflow=prevOverflow;};
          anim.onfinish=clear;anim.oncancel=clear;
        }
      }
      if(nextEditingId){
        const editInput=$('todo-edit-title');
        editInput?.focus();editInput?.select?.();
      }
    }
    $('todo-list')?.addEventListener('click',(e)=>{
      const target=e.target?.closest?.('button');
      if(!target)return;
      e.stopPropagation();
      const id=target.dataset.todoId;
      if(target.dataset.todoToggle&&id){void runTodoAction({action:'toggle',id});return;}
      if(target.dataset.todoCopy&&id){
        const item=(data?.todos?.items||[]).find(i=>i.id===id);
        if(item){
          const parts=[item.title];
          if(item.group)parts.push(`[${item.group}]`);
          if(item.dueDate)parts.push(`(${item.dueDate})`);
          if(item.note)parts.push(`— ${item.note}`);
          const copyVal=parts.join(' ');
          void (async()=>{
            try{if(navigator.clipboard?.writeText)await navigator.clipboard.writeText(copyVal);}catch{}
          })();
          clearTimeout(inlineCopiedTimers.get(id));
          attribute(target,'data-copied','true');
          attribute(target,'title',t('todoCopied'));
          attribute(target,'aria-label',t('todoCopied'));
          inlineCopiedTimers.set(id,setTimeout(()=>{
            inlineCopiedTimers.delete(id);
            if(disposed||!target.isConnected)return;
            attribute(target,'data-copied',null);
            attribute(target,'title',t('todoCopy'));
            attribute(target,'aria-label',t('todoCopy'));
          },1400));
        }
        return;
      }
      if(target.dataset.todoPrio&&id){
        const cur=target.dataset.todoPrio;
        const next=cur==='normal'?'high':(cur==='high'?'low':'normal');
        void runTodoAction({action:'setPriority',id,priority:next});
        return;
      }
      if(target.dataset.todoEdit&&id){
        transitionTodoEdit(id,id);
        return;
      }
      if(target.dataset.todoDelete&&id){
        if(todoEditingId===id)todoEditingId=null;
        void runTodoAction({action:'delete',id});
        return;
      }
      if(target.dataset.todoSaveEdit&&id){void commitTodoEdit(id);return;}
      if(target.dataset.todoCancelEdit){transitionTodoEdit(todoEditingId,null);return;}
    });
    $('todo-list')?.addEventListener('dblclick',(e)=>{
      const titleEl=e.target?.closest?.('.todo-item-title');
      if(!titleEl)return;
      const itemEl=titleEl.closest('.todo-item');
      const id=itemEl?.dataset?.todoId;
      if(!id)return;
      e.stopPropagation();
      transitionTodoEdit(id,id);
    });
    $('todo-list')?.addEventListener('keydown',(e)=>{
      if(!todoEditingId||e.isComposing)return;
      if(e.key==='Enter'&&e.target?.matches?.('input')){e.preventDefault();e.stopPropagation();void commitTodoEdit(todoEditingId);}
      else if(e.key==='Escape'){e.preventDefault();e.stopPropagation();transitionTodoEdit(todoEditingId,null);}
    });
    $('todo-clear-done-btn')?.addEventListener('click',(e)=>{e.stopPropagation();todoEditingId=null;void runTodoAction({action:'clearCompleted'});});
    $('todo-extract-btn')?.addEventListener('click',(e)=>{e.stopPropagation();void triggerExtractFromChat($('todo-extract-btn'));});
    const todosCard=$('todos-card');
    todosCard?.addEventListener('keydown',(e)=>{
      e.stopPropagation();
      if(e.key==='Escape'&&!e.isComposing){
        e.preventDefault();
        if(todoEditingId){todoEditingId=null;renderTodos(data?.todos,true);return;}
        hide();
      }
    });
    for(const type of ['keyup','keypress'])todosCard?.addEventListener(type,(e)=>{e.stopPropagation();});
    for(const chip of root.querySelectorAll('[data-card]')){
      chip.addEventListener('click',(e)=>{e.stopPropagation();if(cardName===chip.dataset.card){hide();}else{show(chip.dataset.card);}});
    }
    // Keep plugin mouse actions inside shadow root; card stays pinned open until explicit close / Esc / outside click.
    for(const type of ['pointerdown','mousedown','click'])root.addEventListener(type,event=>event.stopPropagation());
    for(const button of root.querySelectorAll('.group-trigger'))button.addEventListener('click',()=>{
      const menu=button.parentElement.querySelector('.group-menu');const opening=menu.hidden;closeGroup();
      if(opening){
        groupMenu=menu;menu.hidden=false;button.setAttribute('aria-expanded','true');
        if(!densityMedia.matches&&typeof menu.animate==='function')groupMenuMotion=menu.animate([{opacity:0,transform:'scale(0.96) translateY(-4px)'},{opacity:1,transform:'scale(1) translateY(0)'}],{duration:180,easing:EASE_EXPO});
      }
    });
    for(const button of root.querySelectorAll('.refresh'))button.addEventListener('click',refreshManually);
    for(const button of root.querySelectorAll('[data-language-choice]'))button.addEventListener('click',()=>{closeGroup();void preferences.choose(button.dataset.languageChoice);});
    localize();
    render();refresh();
  }
  const escHtml=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const priorityLabel=p=>p==='high'?t('todoPriorityHigh'):(p==='low'?t('todoPriorityLow'):t('todoPriorityNormal'));
  function syncDraftPriorityButton(animateMorph=false){
    const btn=$('todo-prio-btn');
    if(!btn)return;
    const labelText=priorityLabel(todoDraftPriority);
    attribute(btn,'data-priority',todoDraftPriority);
    if(animateMorph)morphInlineBtn(btn,labelText,{lockWidth:true});
    else{style(btn,'min-width','');text('todo-prio-btn',labelText);}
    const tip=t('todoPriorityToggle',{level:labelText});
    attribute(btn,'title',tip);
    attribute(btn,'aria-label',tip);
  }
  function setTodoError(msg){
    todoError=msg||'';
    const el=$('todo-error');
    if(!el)return;
    text('todo-error',todoError);
    hidden(el,!todoError);
  }
  async function runTodoAction(payload){
    if(todoBusy||!window.agPulseHost?.todoAction)return false;
    todoBusy=true;
    const addBtn=$('todo-add-btn');
    if(addBtn)addBtn.disabled=true;
    try{
      const result=await window.agPulseHost.todoAction(payload);
      if(!result||result.error||!Array.isArray(result.items)){
        setTodoError(t('todoSaveFailed'));
        return false;
      }
      setTodoError('');
      data={...(data||{connection:'live',groups:[],speed:null}),todos:result};
      renderTodos(result,true);
      fit();position();
      return true;
    }catch{
      setTodoError(t('todoSaveFailed'));
      return false;
    }finally{
      todoBusy=false;
      const btn=$('todo-add-btn');
      if(btn)btn.disabled=false;
    }
  }
  async function submitNewTodo(){
    const input=$('todo-input'),groupInput=$('todo-group-input');
    const title=(input?.value||'').trim();
    if(!title){input?.focus();return;}
    const group=(groupInput?.value||'').trim();
    const ok=await runTodoAction({action:'add',title,group,priority:todoDraftPriority,source:'manual',conversationId:conversationId()});
    if(ok){
      if(input){input.value='';input.focus();}
      todoDraftPriority='normal';
      syncDraftPriorityButton();
    }
  }
  async function commitTodoEdit(id){
    const titleInput=$('todo-edit-title'),groupInput=$('todo-edit-group'),noteInput=$('todo-edit-note');
    const title=(titleInput?.value||'').trim();
    if(!title){titleInput?.focus();return;}
    const ok=await runTodoAction({
      action:'update',
      id,
      title,
      group:(groupInput?.value||'').trim(),
      note:(noteInput?.value||'').trim(),
    });
    if(ok){
      todoEditingId=null;
      renderTodos(data?.todos,true);
    }
  }
  const EXTRACT_BLOCK_TOKEN_RE=/(?:^|[^a-z])(?:record|voice|mic|cancel|stop)(?:[^a-z]|$)/i;
  const EXTRACT_BLOCK_ARIA_RE=/(?:^|[^a-z])(?:record|voice|mic|cancel|stop)(?:[^a-z]|$)|语音|語音|录制|錄製|取消|停止/i;
  const EXTRACT_SEND_ARIA_RE=/(?:^|[^a-z])send(?:[^a-z]|$)|发送|發送|傳送/i;
  const normalizeEditorText=s=>String(s||'').replace(/[\u200b\ufeff]/g,'').replace(/\u00a0/g,' ');
  function findExtractSendButton(scope){
    if(!scope)return null;
    const enforceBoxOwner=Boolean(scope.matches?.('[data-testid="agent-input-box"]'));
    const isDisqualified=(b)=>{
      if(!b||b.disabled||b.getAttribute?.('aria-disabled')==='true')return true;
      if(b.closest?.('#'+ID)||!visibleHostElement(b))return true;
      if(enforceBoxOwner&&b.closest?.('[data-testid="agent-input-box"]')!==scope)return true;
      const tid=b.getAttribute?.('data-testid')||'';
      const tip=b.getAttribute?.('data-tooltip-id')||'';
      const aria=b.getAttribute?.('aria-label')||'';
      if(EXTRACT_BLOCK_TOKEN_RE.test(`${tid} ${tip}`))return true;
      if(EXTRACT_BLOCK_ARIA_RE.test(aria))return true;
      return false;
    };
    // Search in strict selector priority order (never a single comma-separated
    // querySelector, because DOM order would let the voice-record button with
    // data-tooltip-id="input-send-button-record-tooltip" win over send-button).
    const selectors=[
      '[data-testid="send-button"]',
      '[data-testid="input-send-button"]',
      '[data-tooltip-id="input-send-button-send-tooltip"]',
    ];
    for(const sel of selectors){
      for(const candidate of scope.querySelectorAll(sel)){
        if(!isDisqualified(candidate))return candidate;
      }
    }
    for(const candidate of scope.querySelectorAll('button[aria-label],[role="button"][aria-label]')){
      if(isDisqualified(candidate))continue;
      const aria=candidate.getAttribute?.('aria-label')||'';
      if(EXTRACT_SEND_ARIA_RE.test(aria))return candidate;
    }
    return null;
  }
  async function triggerExtractFromChat(btn){
    if(!btn||btn.disabled)return;
    clearTimeout(todoExtractTimer);todoExtractTimer=null;
    btn.disabled=true;
    const flash=(labelText)=>{
      clearTimeout(todoExtractTimer);
      morphInlineBtn(btn,labelText,{lockWidth:true});
      btn.disabled=true;
      todoExtractTimer=setTimeout(()=>{
        todoExtractTimer=null;
        if(disposed||!btn.isConnected)return;
        btn.disabled=false;
        style(btn,'min-width','');
        morphInlineBtn(btn,t('todoExtract'),{lockWidth:false});
      },2200);
    };
    try{
      const fallbackBox=document.querySelector('[data-testid="agent-input-box"]')||document.getElementById('antigravity.agentSidePanelInputBox');
      const editor=composer?.editor||fallbackBox?.querySelector('[contenteditable="true"]');
      if(!editor||!visibleHostElement(editor)){flash(t('todoExtractFailed'));return;}
      const existing=normalizeEditorText(editor.textContent).trim();
      if(existing){flash(t('todoExtractDraft'));return;}
      const startConv=conversationId();
      const aborted=()=>disposed||!editor.isConnected||!btn.isConnected||conversationId()!==startConv;
      const cliPath='~/.gemini/config/plugins/antigravity-pulse/compat/todo-cli.py';
      const jsonSchema=`'[{"title":"...","group":"...","priority":"high|normal|low","dueDate":"YYYY-MM-DD|today","note":"...","done":false}]'`;
      const cmd=`python3 ${cliPath} sync --source ai --json ${jsonSchema}`;
      const prompt=language.language==='en'
        ?`Please organize the actionable follow-up items from this conversation into the global Antigravity Pulse todo list by running \`${cmd}\`, then summarize what was added or updated.`
        :(language.language==='zh-TW'
          ?`請把目前對話中需要跟進的待辦事項整理並同步到 Antigravity Pulse 全域待辦清單，直接執行 \`${cmd}\`，完成後簡述新增或更新了哪些條目。`
          :`请把当前对话中需要跟进的待办事项整理并同步到 Antigravity Pulse 全局待办清单，直接运行 \`${cmd}\`，完成后简述新增或更新了哪些条目。`);
      const normPrompt=normalizeEditorText(prompt);
      const hasPrompt=()=>{
        const norm=normalizeEditorText(editor.textContent);
        return norm.includes(normPrompt)||norm.includes('todo-cli.py');
      };
      const focusEnd=()=>{
        editor.focus();
        const sel=window.getSelection?.();
        if(sel&&typeof document.createRange==='function'){
          const range=document.createRange();
          range.selectNodeContents(editor);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      };
      focusEnd();
      try{document.execCommand?.('insertText',false,prompt);}catch{}
      await new Promise(r=>setTimeout(r,60));
      if(aborted()){btn.disabled=false;return;}
      if(!hasPrompt()&&typeof ClipboardEvent==='function'&&typeof DataTransfer==='function'){
        try{
          focusEnd();
          const dt=new DataTransfer();
          dt.setData('text/plain',prompt);
          editor.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
        }catch{}
        await new Promise(r=>setTimeout(r,80));
        if(aborted()){btn.disabled=false;return;}
      }
      if(!hasPrompt()&&typeof InputEvent==='function'){
        try{
          focusEnd();
          editor.dispatchEvent(new InputEvent('beforeinput',{inputType:'insertText',data:prompt,bubbles:true,cancelable:true}));
        }catch{}
        await new Promise(r=>setTimeout(r,120));
        if(aborted()){btn.disabled=false;return;}
      }
      if(!hasPrompt()){flash(t('todoExtractFailed'));return;}
      const currentBox=editor.closest?.('[data-testid="agent-input-box"]')||editor.closest?.('[id="antigravity.agentSidePanelInputBox"]')||composer?.box||composer?.row?.parentElement||composer?.row||null;
      let sendBtn=null;
      for(let attempt=0;attempt<6;attempt++){
        sendBtn=findExtractSendButton(currentBox);
        if(sendBtn)break;
        if(attempt<5){
          await new Promise(r=>setTimeout(r,40));
          if(aborted()){btn.disabled=false;return;}
        }
      }
      if(sendBtn){
        sendBtn.click();
        flash(t('todoExtractSent'));
        clearTimeout(todoHideTimer);
        todoHideTimer=setTimeout(()=>{todoHideTimer=null;if(!disposed&&cardName==='todos')hide();},450);
        return;
      }
      editor.focus();
      if(typeof KeyboardEvent==='function'){
        try{editor.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));}catch{}
      }
      await new Promise(r=>setTimeout(r,120));
      if(aborted()){btn.disabled=false;return;}
      if(!hasPrompt()){
        flash(t('todoExtractSent'));
        clearTimeout(todoHideTimer);
        todoHideTimer=setTimeout(()=>{todoHideTimer=null;if(!disposed&&cardName==='todos')hide();},450);
      }else{
        editor.focus();
        flash(t('todoExtractFilled'));
        clearTimeout(todoHideTimer);
        todoHideTimer=setTimeout(()=>{todoHideTimer=null;if(!disposed&&cardName==='todos')hide();},900);
      }
    }catch{
      if(!disposed&&btn.isConnected)flash(t('todoExtractFailed'));
      else btn.disabled=false;
    }
  }
  function renderTodos(todos,force=false){
    clearInlineChatCards();
    if(!root)return;
    const chip=$('todo-chip');
    if(!todos||typeof todos!=='object'||!Array.isArray(todos.items)){
      if(chip)hidden(chip,true);
      if(cardName==='todos')hide();
      return;
    }
    const items=todos.items;
    const localToday=(()=>{
      if(typeof todos.today==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(todos.today))return todos.today;
      const dt=new Date();
      return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`;
    })();
    const diffDueDays=(fromStr,toStr)=>{
      const a=String(fromStr||'').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const b=String(toStr||'').match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if(!a||!b)return 0;
      return Math.round((Date.UTC(Number(b[1]),Number(b[2])-1,Number(b[3]))-Date.UTC(Number(a[1]),Number(a[2])-1,Number(a[3])))/86400000);
    };
    const activeCount=Number.isSafeInteger(todos.activeCount)?todos.activeCount:items.filter(i=>!i.done).length;
    const doneCount=Number.isSafeInteger(todos.doneCount)?todos.doneCount:items.filter(i=>i.done).length;
    const overdueCount=Number.isSafeInteger(todos.overdueCount)?todos.overdueCount:items.filter(i=>!i.done&&i.dueDate&&i.dueDate<localToday).length;
    const aiCount=Number.isSafeInteger(todos.aiCount)?todos.aiCount:items.filter(i=>i.source==='ai').length;
    const activeGroups=Array.isArray(todos.groups)?todos.groups:[...new Set(items.filter(i=>!i.done&&i.group).map(i=>i.group))];
    const doneGroups=Array.isArray(todos.doneGroups)?todos.doneGroups:[...new Set(items.filter(i=>i.done&&i.group).map(i=>i.group))];
    const allGroups=Array.isArray(todos.allGroups)?todos.allGroups:[...new Set([...activeGroups,...doneGroups])];
    const groups=todoFilter==='done'?doneGroups:(todoFilter==='all'?allGroups:activeGroups);
    const hasHigh=items.some(i=>!i.done&&i.priority==='high');
    const summaryText=t('todoSummary',{active:activeCount,done:doneCount})+(overdueCount>0?` · ${t('todoOverdueChip',{n:overdueCount})}`:'');
    if(chip){
      hidden(chip,false);
      text('todo-count',overdueCount>0?`${activeCount}!`:String(activeCount));
      chip.classList.toggle('has-overdue',overdueCount>0);
      chip.classList.toggle('has-high',hasHigh&&overdueCount===0);
      chip.classList.toggle('all-done',activeCount===0);
      chip.title=summaryText;
    }
    text('todo-summary',summaryText);
    text('todo-tab-active',t('todoFilterActive',{n:activeCount}));
    text('todo-tab-all',t('todoFilterAll',{n:items.length}));
    text('todo-tab-done',t('todoFilterDone',{n:doneCount}));
    for(const tab of root.querySelectorAll('[data-todo-filter]')){
      attribute(tab,'aria-pressed',String(tab.dataset.todoFilter===todoFilter));
    }
    const dl=$('todo-group-datalist');
    if(dl){
      const dlSig=allGroups.join('\u0001');
      if(dl.dataset.sig!==dlSig){
        dl.dataset.sig=dlSig;
        setMarkup(dl,allGroups.map(g=>`<option value="${escHtml(g)}"></option>`).join(''));
      }
    }
    const activeGroupName=todoGroupFilter.startsWith('group:')?todoGroupFilter.slice(6):null;
    if(activeGroupName!==null&&!groups.includes(activeGroupName)){
      todoGroupFilter='all';
    }
    if(todoGroupFilter==='__ai__'&&aiCount===0){
      todoGroupFilter='all';
    }
    const groupBar=$('todo-group-bar');
    if(groupBar){
      const showGroups=groups.length>0||aiCount>0;
      hidden(groupBar,!showGroups);
      if(showGroups){
        const pills=[{key:'all',label:t('todoGroupAll')}];
        if(aiCount>0)pills.push({key:'__ai__',label:`✦ ${t('todoGroupAi')}`});
        for(const g of groups)pills.push({key:`group:${g}`,label:`#${g}`});
        const gSig=pills.map(p=>`${p.key}:${p.label}:${todoGroupFilter===p.key}`).join('|');
        if(groupBar.dataset.sig!==gSig){
          groupBar.dataset.sig=gSig;
          setMarkup(groupBar,pills.map(p=>`<button type="button" class="todo-group-pill" data-todo-group="${escHtml(p.key)}" aria-pressed="${String(todoGroupFilter===p.key)}">${escHtml(p.label)}</button>`).join(''));
        }
      }
    }
    syncVisibleCardPills(false);
    hidden($('todo-clear-done-btn'),doneCount===0);
    const errText=todoError||(todos.error?t('todoSaveFailed'):'');
    const errEl=$('todo-error');
    if(errEl){text('todo-error',errText);hidden(errEl,!errText);}
    if(todoEditingId&&!items.some(i=>i.id===todoEditingId))todoEditingId=null;
    if(todoEditingId&&!force)return;
    const selectedGroup=todoGroupFilter.startsWith('group:')?todoGroupFilter.slice(6):null;
    const filtered=items.filter(item=>{
      if(todoFilter==='active'&&item.done)return false;
      if(todoFilter==='done'&&!item.done)return false;
      if(todoGroupFilter==='__ai__'&&item.source!=='ai')return false;
      if(selectedGroup!==null&&item.group!==selectedGroup)return false;
      return true;
    });
    const list=$('todo-list');
    if(!list)return;
    const sig=JSON.stringify([language.language,localToday,todoFilter,todoGroupFilter,todoEditingId,todos.revision,filtered]);
    if(!force&&todoLastSig===sig)return;
    todoLastSig=sig;
    if(!filtered.length){
      const emptyKey=todoFilter==='done'?'todoEmptyDone':(todoGroupFilter!=='all'||(todoFilter==='active'&&doneCount>0)?'todoEmptyFiltered':'todoEmpty');
      setMarkup(list,`<div class="todo-empty">${escHtml(t(emptyKey))}</div>`);
      if(cardName==='todos')position();
      return;
    }
    const prioTip=p=>t('todoPriorityToggle',{level:priorityLabel(p)});
    setMarkup(list,filtered.map(item=>{
      if(todoEditingId===item.id){
        return `<div class="todo-item editing" data-todo-id="${escHtml(item.id)}">`+
          `<div class="todo-edit-box">`+
            `<input type="text" class="todo-input" id="todo-edit-title" maxlength="140" value="${escHtml(item.title)}" placeholder="${escHtml(t('todoPlaceholder'))}"/>`+
            `<div class="todo-edit-row">`+
              `<input type="text" class="todo-group-input" id="todo-edit-group" list="todo-group-datalist" maxlength="24" value="${escHtml(item.group||'')}" placeholder="${escHtml(t('todoGroupPlaceholder'))}"/>`+
              `<button type="button" class="todo-edit-btn primary" data-todo-save-edit="1" data-todo-id="${escHtml(item.id)}">${escHtml(t('todoSave'))}</button>`+
              `<button type="button" class="todo-edit-btn" data-todo-cancel-edit="1">${escHtml(t('todoCancel'))}</button>`+
            `</div>`+
            `<input type="text" class="todo-group-input" id="todo-edit-note" maxlength="240" value="${escHtml(item.note||'')}" placeholder="${escHtml(t('todoNotePlaceholder'))}"/>`+
          `</div>`+
        `</div>`;
      }
      const metaBadges=[];
      const isOverdue=!item.done&&item.dueDate&&item.dueDate<localToday;
      if(isOverdue){
        metaBadges.push(`<span class="todo-badge overdue">⚠ ${escHtml(t('dueOverdueDays',{n:diffDueDays(item.dueDate,localToday)}))}</span>`);
      }else if(item.dueDate===localToday){
        metaBadges.push(`<span class="todo-badge today">${escHtml(t('dueToday'))}</span>`);
      }else if(item.dueDate){
        const shortDue=item.dueDate.slice(0,4)===localToday.slice(0,4)?item.dueDate.slice(5):item.dueDate;
        metaBadges.push(`<span class="todo-badge">${escHtml(shortDue)}</span>`);
      }
      if(!item.done&&item.status&&item.status!=='todo'){
        const stKey={in_progress:'boardStatusInProgress',review:'boardStatusReview',blocked:'boardStatusBlocked'}[item.status];
        if(stKey)metaBadges.push(`<span class="todo-badge${item.status==='blocked'?' high':' ai'}">${escHtml(t(stKey))}</span>`);
      }
      if(item.priority==='high')metaBadges.push(`<span class="todo-badge high">${escHtml(t('todoPriorityHigh'))}</span>`);
      else if(item.priority==='low')metaBadges.push(`<span class="todo-badge low">${escHtml(t('todoPriorityLow'))}</span>`);
      if(item.group)metaBadges.push(`<span class="todo-badge">#${escHtml(item.group)}</span>`);
      if(item.assigneeConversationId)metaBadges.push(`<span class="todo-badge">@${escHtml(item.assigneeTitle||item.assigneeConversationId.slice(0,8))}</span>`);
      if(item.source==='ai')metaBadges.push(`<span class="todo-badge ai">✦ ${escHtml(t('todoSourceAi'))}</span>`);
      const metaHtml=metaBadges.length?`<div class="todo-meta">${metaBadges.join('')}</div>`:'';
      const noteHtml=item.note?`<div class="todo-note">${escHtml(item.note)}</div>`:'';
      return `<div class="todo-item${item.done?' done':''}${isOverdue?' overdue':''}" data-todo-id="${escHtml(item.id)}">`+
        `<button type="button" class="todo-check" data-todo-toggle="1" data-todo-id="${escHtml(item.id)}" aria-label="${escHtml(item.done?t('todoMarkOpen'):t('todoMarkDone'))}" aria-pressed="${String(Boolean(item.done))}">${svg('check')}</button>`+
        `<div class="todo-body"><div class="todo-item-title">${escHtml(item.title)}</div>${metaHtml}${noteHtml}</div>`+
        `<div class="todo-item-actions">`+
          `<button type="button" class="todo-icon-btn todo-copy-btn"${inlineCopiedTimers.has(item.id)?' data-copied="true"':''} data-todo-copy="1" data-todo-id="${escHtml(item.id)}" title="${escHtml(t(inlineCopiedTimers.has(item.id)?'todoCopied':'todoCopy'))}" aria-label="${escHtml(t(inlineCopiedTimers.has(item.id)?'todoCopied':'todoCopy'))}"><span class="morph-layer morph-idle">${svg('copy')}</span><span class="morph-layer morph-done">${svg('check')}</span></button>`+
          `<button type="button" class="todo-icon-btn${item.priority==='high'?' high':''}" data-todo-prio="${escHtml(item.priority||'normal')}" data-todo-id="${escHtml(item.id)}" title="${escHtml(prioTip(item.priority||'normal'))}" aria-label="${escHtml(prioTip(item.priority||'normal'))}">!</button>`+
          `<button type="button" class="todo-icon-btn" data-todo-edit="1" data-todo-id="${escHtml(item.id)}" title="${escHtml(t('todoEdit'))}" aria-label="${escHtml(t('todoEdit'))}">✎</button>`+
          `<button type="button" class="todo-icon-btn danger" data-todo-delete="1" data-todo-id="${escHtml(item.id)}" title="${escHtml(t('todoDelete'))}" aria-label="${escHtml(t('todoDelete'))}">×</button>`+
        `</div>`+
      `</div>`;
    }).join(''));
    if(cardName==='todos')position();
  }
  function chooseGroup(groups,speed){
    if(chosen&&groups.some(g=>g.id===chosen))return groups.find(g=>g.id===chosen);
    const modelText=((composer?.model?.getAttribute('aria-label')||'')+' '+(composer?.model?.textContent||'')+' '+(speed?.model||'')).toLowerCase();
    return groups.find(g=>/gemini/.test(modelText)?/gemini/i.test(g.id+' '+g.name):/claude|gpt|sonnet|opus|o1|o3/.test(modelText)?/3p|claude|gpt/i.test(g.id+' '+g.name):false)||groups[0]||null;
  }
  function renderQuotaWindow(winKey,prefix){
    const bucket=group?.windows?.[winKey];
    const remaining=bucket?.remaining;
    metricText(`${prefix}-balance`,pct(remaining));
    const fill=$(`${prefix}-fill`),track=$(`${prefix}-track`);
    if(fill){
      style(fill,'width',typeof remaining==='number'?`${Math.max(0,Math.min(1,remaining))*100}%`:'0%');
      style(fill,'background',remaining!==null&&remaining<.05?'var(--pulse-danger)':remaining!==null&&remaining<.2?'var(--pulse-warning)':'');
    }
    if(track){
      if(typeof remaining==='number'){attribute(track,'aria-valuenow',String(Math.round(remaining*100)));attribute(track,'aria-valuemin','0');attribute(track,'aria-valuemax','100');}
      else attribute(track,'aria-valuenow',null);
    }
    text(`${prefix}-reset`,date(bucket?.resetAt));
    text(`${prefix}-countdown`,timer(bucket?.resetAt));
    text(`${prefix}-note`,!bucket?.available?t('noQuota'):bucket.disabled?t('disabledQuota'):remaining===null?t('noFraction'):`${t('sharedQuota')} ${t('quotaSource')}`);
  }
  function renderMetrics(){
    const groups=data?.groups||[],speed=data?.speed||null;
    group=chooseGroup(groups,speed);
    text('group-trigger',group?label(group):t('unavailableQuota'));
    const menu=$('group-menu');
    const optionsKey=groups.map(g=>`${g.id}:${label(g)}:${group?.id===g.id}`).join('|');
    if(menu&&menu.dataset.sig!==optionsKey){
      menu.dataset.sig=optionsKey;
      setMarkup(menu,groups.map(g=>`<button type="button" role="option" data-group-id="${escHtml(g.id)}" aria-selected="${String(group?.id===g.id)}">${escHtml(label(g))}</button>`).join(''));
      for(const btn of menu.querySelectorAll('[data-group-id]')){
        btn.addEventListener('click',(e)=>{
          e.stopPropagation();
          chosen=btn.dataset.groupId;localSet('ag-pulse-group',chosen);
          closeGroup();render();
        });
      }
    }
    for(const el of root.querySelectorAll('.group-name'))el.textContent=group?label(group):'—';
    renderQuotaWindow('5h','five');
    renderQuotaWindow('weekly','week');

    metricText('tps',rate(speed?.tps));
    metricText('session-tps',rate(speed?.tps));
    text('latest-tps',speed?.latestRateStatus==='unreliable'?t('timingUnreliable'):speed?.latestRateStatus==='legacy'?t('ratePending'):speed?.latestTps!=null?`${rate(speed.latestTps)} tok/s`:'—');
    text('samples',speed?t('sample',{rounds:speed.rounds??0,steps:speed.steps??0,requests:speed.measuredRequests??0}):t('waitingRequest'));
    text('model-time',seconds(speed?.modelSeconds));
    text('tool-time',seconds(speed?.toolSeconds));
    text('ttft',seconds(speed?.ttftSeconds));
    text('tokens',speed?.counts?`${count(speed.counts.responseOutput)} / ${count(speed.counts.thinkingOutput)} tok`:'—');
    const savedNote=speed?.restoredFromHistory?' '+t('savedStats',{time:speed.savedAt?date(speed.savedAt):'—'}):'';
    const saveWarning=data?.persistenceError?' '+t('saveFailed'):'';
    text('rate-note',speed?(language.rateNote(speed)+savedNote+saveWarning):t('newConversationStats'));

    const taskUsage=Number.isSafeInteger(speed?.taskUsage?.subagents)&&speed.taskUsage.subagents>0?speed.taskUsage:null;
    const usageSrc=taskUsage||speed,cache=usageSrc?.cache;
    metricText('cache-rate',pct(cache?.hitRate));
    metricText('cache-detail-rate',pct(cache?.hitRate));
    const tokens=usageSrc?.tokens||cache;
    const hasTotal=Boolean(tokens?.measuredRequests&&Number.isSafeInteger(tokens.totalTokens)&&tokens.totalTokens>=0);
    text('cache-total',hasTotal?`${compact(tokens.totalTokens)} tok`:'');
    text('cache-coverage',hasTotal?`${count(tokens.totalTokens)} tok`:'—');
    const inputCov={uncachedTokens:'uncachedRequests',cachedTokens:'cachedRequests',cacheWriteTokens:'cacheWriteRequests'};
    for(const [field,id] of [['cachedTokens','cache-read'],['uncachedTokens','cache-miss'],['cacheWriteTokens','cache-write'],['outputTokens','cache-output']]){
      const avail=field==='outputTokens'?(tokens?.outputAvailable??(tokens?.outputRequests??tokens?.measuredRequests)):(tokens?.[inputCov[field]]??tokens?.inputRequests??tokens?.measuredRequests);
      const known=Number.isSafeInteger(tokens?.[field])&&tokens[field]>=0;
      text(id,avail&&known?`${count(tokens[field])} tok`:'—');
    }
    hidden($('cache-write-row'),!(tokens?.cacheWriteTokens>0));
    hidden($('task-own-row'),!taskUsage);
    hidden($('task-subagents-row'),!taskUsage);
    text('task-subagents-label',taskUsage?t('taskSubagents',{n:count(taskUsage.subagents)}):'');
    if(taskUsage){
      text('task-own',Number.isSafeInteger(taskUsage.ownTokens)&&taskUsage.ownTokens>=0?`${count(taskUsage.ownTokens)} tok`:'—');
      text('task-subagents',taskUsage.loadedSubagents>0&&Number.isSafeInteger(taskUsage.subagentTokens)&&taskUsage.subagentTokens>=0?`${count(taskUsage.subagentTokens)} tok`:'—');
      const taskNote=taskUsage.state==='loading'?t('taskLoading'):taskUsage.state==='partial'?t('taskPartial'):'';
      text('cache-note',taskNote);
      hidden($('cache-note'),!taskNote);
    }else{
      hidden($('cache-note'),true);
    }

    if(data?.usage){
      text('usage-today',compact(data.usage.todayTokens));
      text('usage-month',compact(data.usage.monthTokens));
      usageDashboard?.update(data.usage);
    }else{
      text('usage-today','—');
      text('usage-month','—');
      usageDashboard?.update(null);
    }

    const ctx=speed?.context,hasCap=typeof ctx?.usedFraction==='number';
    const pctVal=hasCap?Math.round(ctx.usedFraction*100):null;
    metricText('context-percent',pctVal!==null?`${pctVal}%`:'—');
    style($('context-ring'),'--used-angle',hasCap?`${Math.min(1,Math.max(0,ctx.usedFraction))*360}deg`:'0deg');
    text('context-summary',hasCap?t('contextUsed',{used:pctVal,remaining:Math.max(0,Math.round((ctx.remainingFraction??1-ctx.usedFraction)*100))}):t('contextUnknown'));
    text('context-tokens',ctx?t('contextTokens',{used:compact(ctx.usedTokens),max:ctx.maxTokens===null?'—':compact(ctx.maxTokens)}):'—');
    text('context-model',ctx?.model||speed?.model||'—');
    style($('context-fill'),'width',hasCap?`${Math.min(1,Math.max(0,ctx.usedFraction))*100}%`:'0%');
    style($('context-fill'),'background',hasCap&&ctx.usedFraction>=.9?'var(--pulse-danger)':'');
  }
  function render(){
    if(!data)return;
    syncHostLocalization();
    clearInlineChatCards();
    if(!root)return;
    syncConversation();
    attribute($('dot'),'class',`dot ${data.connection}`);
    attribute($('dot'),'title',t(data.connection==='live'?'live':data.connection==='stale'?'stale':'offline'));
    renderMetrics();
    renderTodos(data?.todos);
    fit();position();
  }
  function tick(){
    if(!root||!group)return;
    const now=Date.now();
    for(const [winKey,prefix] of [['5h','five'],['weekly','week']]){
      const resetAt=group.windows?.[winKey]?.resetAt;
      text(`${prefix}-countdown`,language.countdown(resetAt,now));
      const ms=Date.parse(resetAt||'');
      if(Number.isFinite(ms)&&ms<=now&&now-lastExpiredRefresh>15000){
        lastExpiredRefresh=now;
        void refresh(true);
      }
    }
  }
  function refreshBusy(busy){
    for(const button of root?.querySelectorAll('.refresh')||[]){
      button.setAttribute('aria-busy',String(busy));button.setAttribute('aria-disabled',String(busy));
      button.dataset.i18nAria=busy?'refreshing':'refresh';button.title=t(button.dataset.i18nAria);button.setAttribute('aria-label',button.title);
    }
  }
  function refreshManually(syncUsage=false){
    if(manualRequest)return manualRequest.promise;
    closeGroup();refreshBusy(true);const started=performance.now();
    const epoch=requestEpoch,request={};manualRequest=request;
    request.promise=(async()=>{
      try{if(pending)await refreshRequest;if(!disposed&&epoch===requestEpoch)await refresh(true,syncUsage);}
      finally{
        // A fast cached response still needs visible press feedback. This does
        // not delay data updates; only the indicator has a 250ms minimum.
        const remaining=250-(performance.now()-started);
        if(remaining>0)await new Promise(resolve=>setTimeout(resolve,remaining));
        if(manualRequest===request){refreshBusy(false);manualRequest=null;}
      }
    })();
    return request.promise;
  }
  function refresh(force=false,syncUsage=false){
    if(disposed)return;
    if(syncConversation())render();
    if(pending||!node?.isConnected)return refreshRequest;
    const conversation=conversationId();
    const epoch=requestEpoch;
    const current=()=>!disposed&&epoch===requestEpoch&&node?.isConnected&&conversation===conversationId()&&conversation===lastConversation;
    pending=true;lastFetch=Date.now();
    const prevRev=!force&&data?.todos&&!data.todos.error&&Number.isSafeInteger(data.todos.revision)?data.todos.revision:undefined;
    const prevToday=prevRev!==undefined&&typeof data.todos.today==='string'?data.todos.today:undefined;
    refreshRequest=(async()=>{
      try{const result=await window.agPulseHost.getMetrics({conversationId:conversation,force,...(syncUsage?{usageSync:true}:{}),...(prevRev!==undefined?{todosRevision:prevRev}:{}),...(prevToday?{todosToday:prevToday}:{})});if(!current())return;if(node)node.style.visibility='visible';if(!conversation||result.speed&&result.speed.conversationId!==conversation)result.speed=null;const prevTodos=data?.todos;if(result.todosUnchanged===true&&prevTodos){result.todos=prevTodos;}else if(prevTodos&&result.todos&&!result.todos.error&&Number.isSafeInteger(prevTodos.revision)&&Number.isSafeInteger(result.todos.revision)&&result.todos.revision<prevTodos.revision){result.todos=prevTodos;}else if(prevTodos&&result.todos===undefined&&result.enabled!==false&&result.connection==='offline'){result.todos=prevTodos;}data=result;if(result.preferences){syncGuide(result.preferences);preferences.sync(result.preferences);guideReady=!preferences.error;}if(Object.hasOwn(result,'theme'))themeController?.setHostTheme(result.theme);render();}
      catch{if(current()&&data){data.connection='stale';data.error=t('reconnecting');render();}}
      finally{if(epoch===requestEpoch){pending=false;refreshRequest=null;}}
    })();
    return refreshRequest;
  }
  const isPulseNode=el=>el===node||el?.id===ID||el?.classList?.contains?.('ag-pulse-inline-chat-host')||Boolean(node?.contains?.(el))||Boolean(el?.closest?.('.ag-pulse-inline-chat-host'));
  const observer=new MutationObserver(records=>{
    const relevant=records.some(record=>{
      if(isPulseNode(record.target))return false;
      if(record.type==='childList'){
        const nodes=[...record.addedNodes,...record.removedNodes];
        if(nodes.length&&nodes.every(isPulseNode))return false;
      }
      return true;
    });
    if(relevant)scheduleLayout();
  });observer.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['style','class','hidden','inert','data-cascade-id','data-testid','data-tooltip-id','aria-label','role','contenteditable']});
  const onKey=e=>{if(e.key==='Escape'&&!e.isComposing&&cardName){e.preventDefault();e.stopPropagation();if(todoEditingId){todoEditingId=null;renderTodos(data?.todos,true);return;}hide();}}, onPointer=e=>{if(node&&!e.composedPath().includes(node))hide();};
  const onFocus=e=>{if(!node||!e.composedPath().includes(node))scheduleLayout();};
  document.addEventListener('keydown',onKey);document.addEventListener('pointerdown',onPointer);document.addEventListener('focusin',onFocus);
  window.addEventListener('resize',scheduleLayout);document.addEventListener('scroll',scheduleLayout,true);
  densityMedia.addEventListener('change',stopDensityMotion);
  const onVisibility=()=>{if(!document.hidden&&!disposed){mount();fit();tick();position();refresh();}};
  document.addEventListener('visibilitychange',onVisibility);
  const timerId=setInterval(()=>{
    if(document.hidden){
      if(Date.now()-lastFetch>10000)refresh();
      return;
    }
    mount();fit();tick();position();
    const curConv=node?.isConnected?conversationId():null;
    if(curConv!==lastConversation||Date.now()-lastFetch>1500)refresh();
  },1000);
  window.__agPulseDispose=()=>{
    disposed=true;requestEpoch++;pending=false;refreshRequest=null;stopDensityMotion();densityFrame=null;densityProbe=null;compactProbe=null;
    clearInterval(timerId);clearTimeout(hoverTimer);clearTimeout(openTimer);clearTimeout(todoExtractTimer);clearTimeout(todoHideTimer);todoExtractTimer=null;todoHideTimer=null;for(const tid of inlineCopiedTimers.values())clearTimeout(tid);inlineCopiedTimers.clear();inlinePillObserver?.disconnect();inlinePillObserver=null;inlinePills.clear();cardMotion?.cancel();groupMenuMotion?.cancel();if(layoutFrame!==null)cancelAnimationFrame(layoutFrame);observer.disconnect();resizeObserver?.disconnect();themeController?.dispose();preferences.dispose();hostTranslator?.dispose();hide();usageDashboard?.dispose();updateMenu?.dispose();clearInlineChatCards();node?.remove();
    document.removeEventListener('keydown',onKey);document.removeEventListener('pointerdown',onPointer);document.removeEventListener('focusin',onFocus);document.removeEventListener('visibilitychange',onVisibility);
    document.removeEventListener('scroll',scheduleLayout,true);window.removeEventListener('resize',scheduleLayout);
    densityMedia.removeEventListener('change',stopDensityMotion);
    document.removeEventListener('DOMContentLoaded',mount);node=null;root=null;composer=null;
    window.__agPulseInlineInstalled=false;delete window.__agPulseDispose;
  };
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});else mount();
};
