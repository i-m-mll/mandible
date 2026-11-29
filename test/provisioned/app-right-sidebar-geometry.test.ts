// @provisioned chromium
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import { runChromium } from '../helpers/chromium';
import { bundleAppStyles, bundleFixture } from '../helpers/fixture-bundle';

type Surface = 'chat' | 'graph' | 'timeline' | 'console';
type Result = Record<string, unknown> & { surface: Surface; width: number; theme: string };

const logoImage = `url("data:image/svg+xml;base64,${Buffer.from(readFileSync(resolve('ui/header-logo.svg'))).toString('base64')}")`;
const styles = bundleAppStyles() + '\n' + ['vendor/window-shell/browser/titlebar.css', 'ui/src/styles/app-frame.css']
  .map((path) => readFileSync(resolve(path), 'utf8')).join('\n') + `\n.app-header__logo { mask-image: ${logoImage}; -webkit-mask-image: ${logoImage}; }`;

let fixtureBundle: string;
let fixtureStyles: string;

function renderCase(surface: Surface, width: number, theme: 'light' | 'dark', native = false, fullRail = false, scale = 1, narrowProof = false, twoPane = false): Result {
  const directory = mkdtempSync(join(tmpdir(), 'mandible-right-sidebar-'));
  try {
    const bundle = fixtureBundle;
    const measure = `
      const wait = () => new Promise(resolve => setTimeout(resolve, 0));
      const rect = node => { const r=node.getBoundingClientRect(); return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}; };
      const edgeTarget = node => { const r=rect(node); return document.elementFromPoint(r.left+0.5,(r.top+r.bottom)/2); };
      const edgeClick = node => { const target=edgeTarget(node); if (!node.contains(target)) throw new Error('Control edge is unreachable: '+node.getAttribute('aria-label')); target.closest('button').click(); };
      const paint = node => {
        const hit=rect(node); const glyph=rect(node.querySelector('svg')); const decoration=getComputedStyle(node,'::before');
        return {kind:node.classList.contains('app-frame__history-button')?'history':node.classList.contains('detail-pane-menu-trigger')?'menu':'toggle',hit,glyph,
          decoration:{width:parseFloat(decoration.width),height:parseFloat(decoration.height),background:decoration.backgroundColor,pointerEvents:decoration.pointerEvents},
          buttonBackground:getComputedStyle(node).backgroundColor,edgeReachable:node.contains(edgeTarget(node))};
      };
      const historyActions={back:0,forward:0};
      window.history.back=()=>historyActions.back++;
      window.history.forward=()=>historyActions.forward++;
      const waitForRunOptions = async () => {
        for (let attempt=0; attempt<50; attempt+=1) {
          const composer=document.querySelector('.conv-compose');
          if (!composer) return;
          const bounds=rect(composer); const inline=document.querySelector('.conv-compose__run-options-inline'); const trigger=document.querySelector('.conv-compose__run-options-trigger');
          const selects=Array.from(inline.querySelectorAll('select'),rect);
          const collapsed=getComputedStyle(inline).visibility==='hidden' && getComputedStyle(trigger).display==='flex';
          const contained=selects.every(select=>select.left>=bounds.left && select.right<=bounds.right);
          if (collapsed || contained) return;
          await wait();
        }
        const composer=document.querySelector('.conv-compose'); const inline=document.querySelector('.conv-compose__run-options-inline'); const trigger=document.querySelector('.conv-compose__run-options-trigger');
        const actions=document.querySelector('.conv-compose__runtime-actions');
        throw new Error('Run options did not reconcile: '+JSON.stringify({composer:rect(composer),runtime:rect(inline.parentElement),inline:rect(inline),scrollWidth:inline.scrollWidth,visibility:getComputedStyle(inline).visibility,trigger:getComputedStyle(trigger).display,selects:Array.from(inline.querySelectorAll('select'),rect),actions:rect(actions),actionChildren:Array.from(actions.children,rect)}));
      };
      (async () => {
        await wait(); await wait();
        const root=document.querySelector('.native-fixture');
        const toggles=()=>document.querySelectorAll('.app-right-sidebar-toggle');
        const sidebar=document.querySelector('.app-right-sidebar');
        const autoCollapsed={right:sidebar.hidden,rightDisplay:getComputedStyle(sidebar).display,view:!root.querySelector('.app-frame').classList.contains('app-frame--left-open')};
        if (${narrowProof}) {
          const stored=JSON.parse(localStorage.getItem('mandible_app_right_sidebar:native-${surface}:v2'));
          document.title=btoa(JSON.stringify({autoCollapsed,stored}));
          return;
        }
        if(sidebar.hidden){ toggles()[0].click(); await wait(); await wait(); }
        if (${twoPane}) {
          const panes=()=>Array.from(sidebar.querySelectorAll('.app-right-sidebar__pane'));
          const split=()=>sidebar.querySelector('.app-right-sidebar__split');
          const state=()=>({panes:panes().map(rect),separator:split()?rect(split()):null,tabs:Array.from(document.querySelectorAll('[role=tablist]'),list=>Array.from(list.querySelectorAll('[role=tab]'),tab=>tab.getAttribute('aria-label')))});
          const choose=async()=>{ await wait(); const item=document.querySelector('[role=menu] [role^=menuitem]'); const focused=document.activeElement===item; const title=item.textContent; item.click(); await wait(); await wait(); return {focused,title,then:document.activeElement.getAttribute('aria-label')}; };
          document.querySelector('.app-frame__right-header .tab-line__trailing button').click();
          const down=await choose();
          const moved=state();
          split().focus(); split().dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true})); await wait();
          const atMax=state();
          split().dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true})); await wait();
          const atMin=state();
          const handle=split(); handle.setPointerCapture=()=>{}; handle.hasPointerCapture=()=>false;
          const y=(atMin.separator.top+atMin.separator.bottom)/2;
          handle.dispatchEvent(new PointerEvent('pointerdown',{pointerId:9,clientY:y,bubbles:true}));
          handle.dispatchEvent(new PointerEvent('pointermove',{pointerId:9,clientY:y+60,bubbles:true}));
          handle.dispatchEvent(new PointerEvent('pointerup',{pointerId:9,clientY:y+60,bubbles:true})); await wait();
          const dragged=state();
          const stored=JSON.parse(localStorage.getItem('mandible_app_right_sidebar:native-${surface}:v2'));
          panes()[1].querySelector('.tab-line__item').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}));
          const up=await choose();
          document.title=btoa(JSON.stringify({surface:'${surface}',width:${width},theme:'${theme}',sidebar:rect(sidebar),down,moved,atMax,atMin,dragged,stored,up,back:state()}));
          return;
        }
        if(!root.querySelector('.app-frame').classList.contains('app-frame--left-open')){ root.querySelector('.app-frame__navigation button:last-child').click(); await wait(); }
        let menuInteraction=null;
        const menuTrigger=document.querySelector('.app-frame__main-header .detail-pane-menu-trigger');
        if(menuTrigger){
          edgeClick(menuTrigger); await wait();
          const menu=document.querySelector('[role=menu]'); const menuBounds=rect(menu);
          const expandedPaint=paint(menuTrigger);
          const item=menu.querySelector('button'); item.focus(); item.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); await wait();
          menuInteraction={menuBounds,anchor:rect(menuTrigger),expandedPaint,closed:!document.querySelector('[role=menu]'),focused:document.activeElement===menuTrigger};
        }
        const frameStates=[];
        const frameGeometry=()=>{
          const bar=document.querySelector('.app-frame__bar'); const main=document.querySelector('.app-frame__main-header');
          const right=document.querySelector('.app-frame__right'); const left=document.querySelector('.view-sidebar');
          const buttons=Array.from(document.querySelectorAll('.app-frame__navigation button,.app-frame__main-header .detail-pane-menu-trigger,.app-frame__right .app-right-sidebar-toggle'),rect);
          const glyphs=Array.from(bar.querySelectorAll('svg,.detail-pane-header__title,.detail-pane-header__supporting-metadata'),rect);
          const logo=document.querySelector('.app-header__logo'); const rail=document.querySelector('.app-rail');
          const railButton=rail.querySelector('.app-rail__item'); const workspace=document.querySelector('.app-layout');
          const back=document.querySelector('[aria-label=Back]');
          const hit=node=>{const r=rect(node);return node.contains(document.elementFromPoint((r.left+r.right)/2,(r.top+r.bottom)/2));};
          return {logo:rect(logo),rail:rect(rail),railButton:rect(railButton),workspace:rect(workspace),backReachable:hit(back),railReachable:hit(railButton),reservation:parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--shell-window-controls-reservation')),leftOpen:Boolean(left),rightOpen:!sidebar.hidden,leftSeam:left?rect(left).right:null,main:rect(main),right:rect(right),dock:rect(sidebar),bar:rect(bar),buttons,glyphs};
        };
        if(root.classList.contains('native-fixture--chat')){
          frameStates.push(frameGeometry());
          const leftToggle=root.querySelector('.app-frame__navigation button:last-child');
          leftToggle.click(); await wait(); frameStates.push(frameGeometry());
          toggles()[0].click(); await wait(); frameStates.push(frameGeometry());
          leftToggle.click(); await wait(); frameStates.push(frameGeometry());
          toggles()[0].click(); await wait();
          const leftResize=document.querySelector('.view-sidebar [role=separator]'); leftResize.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})); await wait(); frameStates.push(frameGeometry());
        }
        let fullscreen=null;
        if ('${native}' === 'true' && root.classList.contains('native-fixture--chat')) {
          const back=document.querySelector('[aria-label=Back]'); const logo=document.querySelector('.app-header__logo');
          const before=frameGeometry();
          window.dispatchEvent(new CustomEvent('fixture-native-reservation',{detail:0})); await wait(); const during=frameGeometry();
          window.dispatchEvent(new CustomEvent('fixture-native-reservation',{detail:88})); await wait(); const after=frameGeometry();
          fullscreen={before,during,after,retained:back===document.querySelector('[aria-label=Back]')&&logo===document.querySelector('.app-header__logo')};
        }
        const controls=Array.from(document.querySelectorAll('.app-frame__bar .app-frame__button,.app-frame__bar .app-right-sidebar-toggle,.app-frame__bar .detail-pane-menu-trigger'));
        edgeClick(document.querySelector('[aria-label=Back]'));
        edgeClick(document.querySelector('[aria-label=Forward]'));
        for (const toggle of controls.filter(node=>node.hasAttribute('aria-pressed'))) { edgeClick(toggle); await wait(); edgeClick(toggle); await wait(); }
        const body=document.querySelector('.app-right-sidebar__body');
        const header=document.querySelector('.app-frame__bar');
        const reopenedLayout={right:!sidebar.hidden,view:root.querySelector('.app-frame').classList.contains('app-frame--left-open'),mainWidth:rect(document.querySelector('main')).width,
          presentation:sidebar.dataset.presentation,mainInert:document.querySelector('main').hasAttribute('inert'),railInert:document.querySelector('.app-rail').hasAttribute('inert')};
        const scrollOwner=root.classList.contains('native-fixture--chat')?(body.querySelector('.detail-pane-shell__body')||body):body;
        const scrollBefore=scrollOwner.scrollTop; scrollOwner.scrollTop=30;
        const tabLine=document.querySelector('.app-frame__right-header .tab-line');
        const initial={toggleCount:toggles().length,pressed:toggles()[0].getAttribute('aria-pressed'),sidebar:rect(sidebar),header:rect(header),body:rect(body),tabLine:tabLine?rect(tabLine):null,rightCell:Array.from(document.querySelector('.app-frame__right').children,node=>node.className),sidebarTablists:sidebar.querySelectorAll('[role=tablist]').length,headerTablists:document.querySelectorAll('.app-frame__bar [role=tablist]').length,disabledTabs:Array.from(document.querySelectorAll('[role=tab][aria-disabled=true]'),node=>node.getAttribute('aria-label')),summaries:Array.from(document.querySelectorAll('[role=tab]'),node=>[node.getAttribute('aria-label'),node.querySelector('.tab-line__summary')?.textContent??null,Boolean(node.querySelector('.tab-line__summary .shell-status'))]),scrollMoved:scrollOwner.scrollTop>scrollBefore,
          bodyOverflow:getComputedStyle(body).overflowY, nestedVerticalScroll:Array.from(body.querySelectorAll('*')).filter(n=>['auto','scroll'].includes(getComputedStyle(n).overflowY)).length,
          presentation:sidebar.dataset.presentation,mainInert:document.querySelector('main').hasAttribute('inert'),railInert:document.querySelector('.app-rail').hasAttribute('inert')};
        const overviewPanel=document.querySelector('#app-right-sidebar-panel-issues');
        const overviewContent=overviewPanel?.querySelector('.chat-right-sidebar__detail');
        const overviewScrollTop=scrollOwner.scrollTop;
        const tabs=Array.from(document.querySelectorAll('[role=tab]'));
        let tabResult=null;
        if(tabs.length){ tabs[0].focus(); tabs[0].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true})); await wait(); const switched={selected:document.querySelector('[role=tab][aria-selected=true]').getAttribute('aria-label'),focused:document.activeElement.getAttribute('aria-label')}; const contentRetainedWhileHidden=overviewContent===document.querySelector('#app-right-sidebar-panel-issues .chat-right-sidebar__detail'); tabs[0].click(); await wait(); const overviewScrollPreserved=overviewScrollTop===scrollOwner.scrollTop; const overviewContentRetained=contentRetainedWhileHidden&&overviewContent===document.querySelector('#app-right-sidebar-panel-issues .chat-right-sidebar__detail'); tabs[1].click(); await wait(); tabResult={...switched,accessibleNames:tabs.map(n=>n.getAttribute('aria-label')),titleRows:document.querySelectorAll('.chat-right-sidebar__detail .detail-pane-shell__header').length,overviewContentRetained,overviewScrollPreserved}; }
        const separator=document.querySelector('.app-right-sidebar__resize'); separator.focus(); separator.dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true})); await wait();
        const keyboardWidth=parseFloat(getComputedStyle(root.querySelector('.app-layout')).getPropertyValue('--app-right-sidebar-width'));
        separator.setPointerCapture=()=>{}; separator.hasPointerCapture=()=>false;
        separator.dispatchEvent(new PointerEvent('pointerdown',{pointerId:7,clientX:500,bubbles:true}));
        separator.dispatchEvent(new PointerEvent('pointermove',{pointerId:7,clientX:550,bubbles:true}));
        separator.dispatchEvent(new PointerEvent('pointerup',{pointerId:7,clientX:550,bubbles:true})); await wait();
        const pointerWidth=parseFloat(getComputedStyle(root.querySelector('.app-layout')).getPropertyValue('--app-right-sidebar-width'));
        const beforeStream=document.querySelector('[role=tab][aria-selected=true]')?.getAttribute('aria-label');
        document.querySelector('[data-stream-update]')?.click(); await wait();
        const afterStream=document.querySelector('[role=tab][aria-selected=true]')?.getAttribute('aria-label');
        const preservedScrollOwner=root.classList.contains('native-fixture--chat')?(document.querySelector('.app-right-sidebar__body .detail-pane-shell__body')||document.querySelector('.app-right-sidebar__body')):document.querySelector('.app-right-sidebar__body');
        preservedScrollOwner.scrollTop=31;
        const preservedScrollTop=preservedScrollOwner.scrollTop;
        separator.focus(); separator.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})); await wait(); await wait();
        const closedToggle=toggles()[0]; const closedHeader=closedToggle.closest('.app-frame__bar');
        const closed={count:toggles().length,pressed:closedToggle.getAttribute('aria-pressed'),focused:document.activeElement===closedToggle,
          inHeader:Boolean(closedHeader),rightmost:closedHeader?closedHeader.querySelector('.app-frame__right')?.lastElementChild===closedToggle:false,
          header:closedHeader?rect(closedHeader):null,toggle:rect(closedToggle),sidebar:rect(sidebar),display:getComputedStyle(sidebar).display,
          mainInert:document.querySelector('main').hasAttribute('inert')};
        toggles()[0].click(); await wait(); await wait(); await waitForRunOptions();
        const reopenedScrollOwner=root.classList.contains('native-fixture--chat')?(document.querySelector('.app-right-sidebar__body .detail-pane-shell__body')||document.querySelector('.app-right-sidebar__body')):document.querySelector('.app-right-sidebar__body');
        const reopened={count:toggles().length,pressed:toggles()[0].getAttribute('aria-pressed'),focused:document.activeElement===toggles()[0],scrollTop:reopenedScrollOwner.scrollTop};
        const chat=document.querySelector('.chat-detail-frame'); const composer=document.querySelector('.conv-compose'); const transcript=document.querySelector('.conv-transcript');
        const transcriptScroll=document.querySelector('.stream-renderer__scroll'); const finalContent=document.querySelector('[data-transcript-final-content]');
        if(transcriptScroll) transcriptScroll.scrollTop=transcriptScroll.scrollHeight;
        const transcriptScrollState=transcriptScroll?{clientHeight:transcriptScroll.clientHeight,scrollHeight:transcriptScroll.scrollHeight,scrollTop:transcriptScroll.scrollTop}:null;
        const transcriptOuterState=transcript?{clientHeight:transcript.clientHeight,scrollHeight:transcript.scrollHeight,scrollTop:transcript.scrollTop}:null;
        const transcriptStyle=transcriptScroll?getComputedStyle(transcriptScroll):null;
        const transcriptBorderLeft=transcriptStyle?parseFloat(transcriptStyle.borderLeftWidth):0;
        const transcriptBorderRight=transcriptStyle?parseFloat(transcriptStyle.borderRightWidth):0;
        const scrollbarGutter=transcriptScroll?Math.max(0,(transcriptScroll.offsetWidth-transcriptScroll.clientWidth-transcriptBorderLeft-transcriptBorderRight)/2):0;
        const transcriptInlineInsets=transcriptStyle?{left:transcriptBorderLeft+scrollbarGutter+parseFloat(transcriptStyle.paddingLeft),right:transcriptBorderRight+scrollbarGutter+parseFloat(transcriptStyle.paddingRight)}:null;
        const overlayControl=document.querySelector('.detail-pane-shell__overlay-control');
        const maskStyle=overlayControl?getComputedStyle(overlayControl,'::before'):null; const overlayRect=overlayControl?rect(overlayControl):null; const composerRect=composer?rect(composer):null;
        const composerStyle=composer?getComputedStyle(composer):null;
        const composerMargins=composerStyle?{left:parseFloat(composerStyle.marginLeft),right:parseFloat(composerStyle.marginRight)}:null;
        const mask=maskStyle&&overlayRect?{left:overlayRect.left+parseFloat(maskStyle.left),right:overlayRect.right-parseFloat(maskStyle.right),
          top:overlayRect.top+parseFloat(maskStyle.top),bottom:overlayRect.bottom-parseFloat(maskStyle.bottom),background:maskStyle.backgroundColor,zIndex:maskStyle.zIndex}:null;
        const inline=document.querySelector('.conv-compose__run-options-inline'); const trigger=document.querySelector('.conv-compose__run-options-trigger');
        const selectRects=Array.from(inline?.querySelectorAll('select')||[],rect);
        const submit=document.querySelector('.conv-compose__send'); const submitVisual=submit?getComputedStyle(submit,'::before'):null; const submitIcon=submit?.querySelector('svg');
        const jump=document.querySelector('.stream-renderer__scroll-btn'); const jumpVisual=jump?getComputedStyle(jump,'::before'):null; const jumpIcon=jump?.querySelector('svg');
        const runOptions=composer?{visible:getComputedStyle(inline).visibility!=='hidden' && getComputedStyle(inline).display!=='none',selectRects,composer:composerRect}:null;
        const jumpControl=jump?{hit:rect(jump),visual:{width:parseFloat(jumpVisual.width),height:parseFloat(jumpVisual.height)},icon:rect(jumpIcon),label:jump.getAttribute('aria-label'),title:jump.getAttribute('title')}:null;
        const titleErrors=document.querySelector('[data-title-errors]');
        const controlPaint=controls.map(node=>{node.focus({preventScroll:true});return paint(node);});
        document.querySelector('[aria-label=Back]').focus({preventScroll:true});
        document.title=btoa(JSON.stringify({surface:'${surface}',width:${width},theme:'${theme}',autoCollapsed,reopenedLayout,initial,tabResult,keyboardWidth,pointerWidth,beforeStream,afterStream,closed,reopened,frameStates,fullscreen,menuInteraction,controlPaint,historyActions,
          productionClass:body.querySelector('.detail-pane-shell')?.className||null,
          chatGeometry:chat?{header:rect(document.querySelector('.app-frame__bar')),body:rect(chat.querySelector('.detail-pane-shell__body')),overlayControl:rect(chat.querySelector('.detail-pane-shell__overlay-control')),overlayPointerEvents:getComputedStyle(overlayControl).pointerEvents,composer:composerRect,composerMargins,composerPointerEvents:getComputedStyle(composer).pointerEvents,transcript:rect(transcript),transcriptViewport:rect(transcriptScroll),transcriptClearance:parseFloat(getComputedStyle(chat).getPropertyValue('--detail-pane-overlay-control-scroll-space')),transcriptPaddingBottom:parseFloat(transcriptStyle.paddingBottom),transcriptInlineInsets,transcriptScrollState,transcriptOuterState,finalContent:rect(finalContent),mask,mainBackground:getComputedStyle(document.querySelector('.app-content')).backgroundColor}:null,
          runOptions,jumpControl,preservedScrollTop,
          stored:localStorage.getItem('mandible_app_right_sidebar:native-${surface}:v2'),
          deterministicRetry:titleErrors?.dataset.deterministicRetry,transientRetry:titleErrors?.dataset.transientRetry,titleCopy:titleErrors?.textContent}));
      })().catch(error=>document.title='fixture-error:'+btoa(String(error?.stack||error)));
    `;
    const html = `<!doctype html><html data-theme="${theme}"${native ? ' data-shell-host="native" data-shell-window-controls="overlay" style="--shell-window-controls-reservation: 88px"' : ''}><head><style>${styles}</style><style>${fixtureStyles}</style><style>*{box-sizing:border-box}html,body,.app-shell{margin:0;width:100%;height:520px;overflow:clip}.native-main{padding:24px}.native-fixture .app-content{min-width:0;padding:0}.fixture-split{display:flex;min-width:0;height:100%}.fixture-split>.conv-detail{flex:1;min-width:0}.native-fixture .conv-detail{height:100%}.native-fixture--chat .chat-right-sidebar__content::after{content:'';display:block;height:900px}[data-title-errors]{display:none}</style></head><body><script>${bundle}</script><script>${measure}</script></body></html>`;
    const evidenceDirectory = process.env.MANDIBLE_GEOMETRY_EVIDENCE_DIR;
    const evidenceName = `${surface}-${width}-${theme}-${native ? 'native' : 'browser'}-${fullRail ? 'expanded' : 'icons'}-${scale}`;
    if (evidenceDirectory) mkdirSync(evidenceDirectory, { recursive: true });
    const screenshotPath = evidenceDirectory ? join(evidenceDirectory, evidenceName + '.png') : null;
    const screenshotArgs = screenshotPath ? [`--screenshot=${screenshotPath}`] : [];
    const path = join(directory, 'fixture.html');
    writeFileSync(path, html);
    const rendered = runChromium([...screenshotArgs, '--run-all-compositor-stages-before-draw', '--virtual-time-budget=3000', '--dump-dom', `--force-device-scale-factor=${scale}`, `--window-size=${width},600`, `file://${path}?surface=${surface}${fullRail ? '&fullRail' : ''}`], { encoding: 'utf8', maxBuffer: 20_000_000 });
    if (rendered.status !== 0) throw new Error(`Chromium sidebar fixture failed: ${rendered.stderr}`);
    const fixtureError = rendered.stdout.match(/<title>fixture-error:([^<]+)<\/title>/)?.[1];
    if (fixtureError) throw new Error(Buffer.from(fixtureError, 'base64').toString('utf8'));
    const encoded = rendered.stdout.match(/<title>([^<]+)<\/title>/)?.[1];
    if (!encoded || encoded === 'ready') throw new Error(`Chromium did not emit sidebar results (title=${encoded ?? 'none'}): ${rendered.stderr}\n${rendered.stdout.slice(-3000)}`);
    const result = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as Result;
    if (evidenceDirectory) writeFileSync(join(evidenceDirectory, evidenceName + '.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('production app right sidebar geometry and interaction', () => {
  beforeAll(async () => {
    const bundled = await bundleFixture({
      entryPoints: [resolve('test/provisioned/fixtures/app-right-sidebar-native-fixture.tsx')], loader: { '.woff2': 'empty' }, minify: true,
    });
    fixtureBundle = bundled.js;
    fixtureStyles = bundled.css;
  });
  const cases: Array<{ surface: Surface; width: number; theme: 'light' | 'dark'; native?: boolean; fullRail?: boolean; scale?: number }> = [
    { surface: 'chat', width: 1280, theme: 'light' },
    { surface: 'chat', width: 962, theme: 'dark' },
    { surface: 'chat', width: 830, theme: 'light' },
    { surface: 'graph', width: 1280, theme: 'dark' },
    { surface: 'timeline', width: 962, theme: 'light' },
    { surface: 'console', width: 830, theme: 'dark' },
    { surface: 'chat', width: 960, theme: 'dark', fullRail: true },
    { surface: 'chat', width: 850, theme: 'dark', native: true },
    { surface: 'chat', width: 1280, theme: 'light', native: true, fullRail: true },
    { surface: 'chat', width: 1280, theme: 'dark', fullRail: true, scale: 1.25 },
  ];
  it.each(cases)('preserves the $surface sidebar at $width px in $theme', ({ surface, width, theme, native, fullRail, scale }) => {
    const result = renderCase(surface, width, theme, native, fullRail, scale);
    expect(result.historyActions).toEqual({ back: 1, forward: 1 });
    for (const control of result.controlPaint as Array<{ kind: string; hit: {width:number;height:number}; glyph:{width:number;height:number}; decoration:{width:number;height:number;background:string;pointerEvents:string}; buttonBackground:string;edgeReachable:boolean }>) {
      expect(control.edgeReachable, JSON.stringify(control)).toBe(true);
      expect(control.decoration.pointerEvents).toBe('none');
    }
    expect(result.autoCollapsed).toEqual({ right: false, rightDisplay: 'grid', view: false });
    expect(result.reopenedLayout).toMatchObject({
      right: true,
      view: true,
      presentation: 'dock',
      mainInert: false,
      railInert: false,
    });
    expect((result.reopenedLayout as { mainWidth: number }).mainWidth).toBeGreaterThan(0);
    const initial = result.initial as Record<string, unknown>;
    expect(initial, `${result.surface}/${result.width}/${result.theme} initial sidebar`).toMatchObject({ toggleCount: 1, pressed: 'true', scrollMoved: true });
    expect(initial.bodyOverflow).toBe(result.surface === 'chat' ? 'hidden' : 'auto');
    expect(initial.presentation).toBe('dock');
    const sidebarRect = initial.sidebar as { left: number; right: number; width: number };
    expect(sidebarRect.left, `${result.surface}/${result.width}/${result.theme} sidebar visible`).toBeGreaterThanOrEqual(0);
    expect(initial.rightCell, 'the header right cell holds the tab line host and the toggle').toEqual(['app-frame__right-header', 'app-right-sidebar-toggle']);
    const header = initial.header as { top: number; bottom: number };
    const bodyTop = (initial.body as { top: number }).top;
    expect(header.bottom).toBe(bodyTop);
    expect(initial.sidebarTablists, 'no tab line sits inside a single-pane sidebar').toBe(0);
    if (result.surface === 'chat' || result.surface === 'console') {
      const tabLine = initial.tabLine as { top: number; bottom: number; left: number };
      expect(initial.headerTablists).toBe(1);
      expect(tabLine.top, 'the tab line sits in the top bar').toBeCloseTo(header.top, 1);
      expect(tabLine.bottom).toBeCloseTo(header.bottom, 1);
      expect(tabLine.left, 'the tab line starts at the sidebar edge').toBeCloseTo(sidebarRect.left, 0);
    } else {
      expect(initial.headerTablists, 'a single fixed tab has no tab line').toBe(0);
    }
    if (result.surface === 'chat') {
      expect(initial.disabledTabs).toEqual(['Preview']);
      expect(initial.summaries).toEqual([['Issues', '3', false], ['Agents', '2', true], ['Preview', null, false]]);
    }
    expect(result.closed, `${result.surface}/${result.width}/${result.theme} closed toggle`).toMatchObject({
      count: 1,
      pressed: 'false',
      focused: true,
      display: 'none',
      sidebar: { width: 0 },
      mainInert: false,
    });
    expect(result.reopened, `${result.surface}/${result.width}/${result.theme} reopened toggle`).toMatchObject({ count: 1, pressed: 'true', focused: true });
    expect((result.reopened as { scrollTop: number }).scrollTop, `${result.surface}/${result.width}/${result.theme} preserved scroll`)
      .toBe(result.preservedScrollTop);
    expect(result.keyboardWidth).toBeLessThan(result.width);
    expect(result.pointerWidth).toBeLessThanOrEqual(result.keyboardWidth as number);
    expect(result.stored).toContain('"width"');
    expect(initial).toMatchObject({ mainInert: false, railInert: false });
    if (result.tabResult) {
      expect(result.tabResult).toMatchObject({ focused: result.surface === 'chat' ? 'Agents' : 'Message Info', selected: result.surface === 'chat' ? 'Agents' : 'Message Info' });
      if (result.surface === 'chat') {
        expect(result.tabResult).toMatchObject({
          accessibleNames: ['Issues', 'Agents', 'Preview'],
          titleRows: 0,
          overviewContentRetained: true,
          overviewScrollPreserved: true,
        });
      }
    }
    if (result.surface === 'console' || result.surface === 'chat') expect(result.afterStream).toBe(result.beforeStream);
    if (result.surface === 'chat') {
      type Rect = { top: number; bottom: number; left: number; right: number };
      const geometry = result.chatGeometry as {
        header: Rect;
        body: Rect;
        overlayControl: Rect;
        overlayPointerEvents: string;
        composer: Rect;
        composerMargins: { left: number; right: number };
        composerPointerEvents: string;
        transcriptViewport: Rect;
        transcriptClearance: number;
        transcriptPaddingBottom: number;
        transcriptInlineInsets: { left: number; right: number };
        transcriptScrollState: { clientHeight: number; scrollHeight: number; scrollTop: number };
        transcriptOuterState: { clientHeight: number; scrollHeight: number; scrollTop: number };
        finalContent: Rect;
        mask: Rect & { background: string };
        mainBackground: string;
      };
      expect(result.closed).toMatchObject({ inHeader: true, rightmost: true });
      expect(geometry.header.bottom).toBeCloseTo(geometry.body.top, 2);
      expect(result.menuInteraction).toMatchObject({ closed: true, focused: true });
      const menu = result.menuInteraction as { menuBounds: Rect; anchor: Rect };
      expect(menu.menuBounds.top).toBeGreaterThanOrEqual(menu.anchor.bottom);
      type FrameGeometry = { logo: Rect; rail: Rect; railButton: Rect; workspace: Rect; backReachable: boolean; railReachable: boolean; reservation: number; leftOpen: boolean; rightOpen: boolean; leftSeam: number | null; main: Rect; right: Rect; dock: Rect; bar: Rect; buttons: Rect[]; glyphs: Rect[] };
      for (const state of result.frameStates as FrameGeometry[]) {
        expect(state.backReachable).toBe(true);
        expect(state.railReachable).toBe(true);
        if (state.leftOpen) expect(state.main.left).toBeCloseTo(state.leftSeam!, 0);
        else expect(state.main.left - state.buttons[2].right).toBeLessThan(state.buttons[0].right - state.buttons[0].left);
        if (state.rightOpen) expect(state.right.left).toBeCloseTo(state.dock.left, 0);
        expect(state.buttons.at(-1)!.right).toBeLessThanOrEqual(state.bar.right);
        for (let i=1; i<state.buttons.length; i++) expect(state.buttons[i].left).toBeGreaterThanOrEqual(state.buttons[i-1].right);
      }
      if (result.fullscreen) {
        const fullscreen = result.fullscreen as { before: FrameGeometry; during: FrameGeometry; after: FrameGeometry; retained: boolean };
        expect(fullscreen.retained).toBe(true);
        expect(fullscreen.during.reservation).toBe(0);
        expect(fullscreen.during.backReachable).toBe(true);
        expect(fullscreen.after.logo).toEqual(fullscreen.before.logo);
        expect(fullscreen.during.railButton).toEqual(fullscreen.before.railButton);
        expect(fullscreen.during.workspace).toEqual(fullscreen.before.workspace);
      }
      expect(geometry.body.bottom).toBeCloseTo(geometry.overlayControl.bottom, 2);
      expect(geometry.overlayControl.top).toBeLessThan(geometry.body.bottom);
      expect(geometry.overlayControl.left).toBeCloseTo(geometry.body.left, 0);
      expect(geometry.overlayControl.right).toBeCloseTo(geometry.body.right, 0);
      expect(geometry.overlayPointerEvents).toBe('none');
      expect(geometry.composer.top).toBeGreaterThanOrEqual(geometry.overlayControl.top);
      expect(geometry.composer.bottom).toBeLessThanOrEqual(geometry.overlayControl.bottom);
      expect(geometry.composerPointerEvents).toBe('auto');
      if (result.runOptions?.visible) {
        for (const select of result.runOptions.selectRects) {
          expect(select.left).toBeGreaterThanOrEqual(result.runOptions.composer.left);
          expect(select.right).toBeLessThanOrEqual(result.runOptions.composer.right);
        }
      }
      if (result.width >= 1100) {
        expect(geometry.composer.left).toBeGreaterThan(geometry.transcriptViewport.left);
        expect(geometry.composer.right).toBeLessThan(geometry.transcriptViewport.right);
        expect(geometry.transcriptViewport.left).toBeCloseTo(geometry.body.left, 0);
        expect(geometry.transcriptViewport.right).toBeCloseTo(geometry.body.right, 0);
      }
      expect(geometry.transcriptViewport.top).toBeCloseTo(geometry.body.top, 0);
      expect(geometry.transcriptViewport.bottom).toBeCloseTo(geometry.body.bottom, 0);
      const composerHeight = geometry.composer.bottom - geometry.composer.top;
      const composerBottomGap = geometry.transcriptViewport.bottom - geometry.composer.bottom;
      const transcriptMaxScroll = geometry.transcriptScrollState.scrollHeight - geometry.transcriptScrollState.clientHeight;
      expect(geometry.transcriptClearance).toBeCloseTo(composerHeight + (2 * composerBottomGap), 0);
      expect(geometry.transcriptPaddingBottom).toBe(0);
      expect(transcriptMaxScroll).toBeGreaterThan(0);
      expect(Math.abs(geometry.transcriptScrollState.scrollTop - transcriptMaxScroll)).toBeLessThanOrEqual(1);
      expect(geometry.transcriptOuterState.scrollHeight).toBe(geometry.transcriptOuterState.clientHeight);
      expect(geometry.transcriptOuterState.scrollTop).toBe(0);
      if (result.width >= 1100) {
        expect(Math.abs(geometry.finalContent.left - geometry.transcriptViewport.left - geometry.transcriptInlineInsets.left)).toBeLessThanOrEqual(1);
        expect(Math.abs(geometry.transcriptViewport.right - geometry.finalContent.right - geometry.transcriptInlineInsets.right)).toBeLessThanOrEqual(1);
        expect(geometry.composer.left - geometry.overlayControl.left).toBeCloseTo(geometry.composerMargins.left, 0);
        expect(geometry.overlayControl.right - geometry.composer.right).toBeCloseTo(geometry.composerMargins.right, 0);
        expect(geometry.mask.left).toBeCloseTo(geometry.body.left, 0);
        expect(geometry.mask.right).toBeCloseTo(geometry.composer.right, 0);
      }
      expect(geometry.finalContent.bottom).toBeLessThanOrEqual(geometry.composer.top - composerBottomGap + 0.5);
      expect(Math.abs(geometry.mask.top - (geometry.composer.top + ((geometry.composer.bottom - geometry.composer.top) / 2)))).toBeLessThanOrEqual(1);
      expect(geometry.mask.bottom).toBeCloseTo(geometry.overlayControl.bottom, 0);
      expect(result).toMatchObject({ deterministicRetry: 'false', transientRetry: 'true' });
      expect(String(result.titleCopy)).not.toContain('provider_metadata_missing');
    }
  });

  it('stacks two panes that a tab moves between and the separator resizes', () => {
    type Rect = { top: number; bottom: number; height: number };
    type State = { panes: Rect[]; separator: Rect | null; tabs: string[][] };
    const result = renderCase('chat', 1280, 'light', false, false, 1, false, true) as unknown as {
      sidebar: Rect; down: { focused: boolean; title: string; then: string }; up: { focused: boolean; title: string; then: string };
      moved: State; atMax: State; atMin: State; dragged: State; back: State; stored: { layout: { panes: { tabs: string[] }[]; split: number } };
    };
    expect(result.down).toEqual({ focused: true, title: 'Move to lower pane', then: 'Issues' });
    expect(result.moved.tabs).toEqual([['Agents', 'Preview'], ['Issues']]);
    const [upper, lower] = result.moved.panes as [Rect, Rect];
    expect(upper.top).toBeGreaterThanOrEqual(result.sidebar.top);
    expect(lower.bottom).toBeCloseTo(result.sidebar.bottom, 0);
    const middle = (rect: Rect) => (rect.top + rect.bottom) / 2;
    expect(middle(result.moved.separator!)).toBeCloseTo(upper.bottom, 0);
    expect(result.atMax.panes[1]!.height).toBeCloseTo(160, 0);
    expect(result.atMin.panes[0]!.height).toBeCloseTo(160, 0);
    expect(result.dragged.panes[0]!.height).toBeCloseTo(220, 0);
    expect(middle(result.dragged.separator!)).toBeCloseTo(result.dragged.panes[0]!.bottom, 0);
    expect(result.stored.layout.panes.map(pane => pane.tabs)).toEqual([['agents', 'preview'], ['issues']]);
    const total = result.dragged.panes[0]!.height + result.dragged.panes[1]!.height;
    expect(result.stored.layout.split * total).toBeCloseTo(220, 0);
    expect(result.up).toEqual({ focused: true, title: 'Move to upper pane', then: 'Issues' });
    expect(result.back).toMatchObject({ separator: null, tabs: [['Agents', 'Preview', 'Issues']] });
  });

  it('folds a narrow startup drawer without persisting the fold', () => {
    const result = renderCase('chat', 600, 'dark', false, false, 1, true);
    expect(result.autoCollapsed).toEqual({ right: true, rightDisplay: 'none', view: false });
    expect(result.stored).toEqual({ open: true, width: 380, layout: { panes: [{ tabs: [], active: null }], split: 0.5 }, entityPane: 0 });
  });
});
