const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=process.env.GWATCH_WINDOW_TEST_ROOT;
assert(root);app.setPath('userData',root);app.disableHardwareAcceleration();
const actions=[];
ipcMain.handle('test:action',(_,action)=>actions.push(action));
app.whenReady().then(async()=>{
 const renderer=path.resolve(__dirname,'../src/renderer');
 const preload=path.join(root,'preload.cjs');
 fs.writeFileSync(preload,`const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('gwatch',{windowAction:a=>ipcRenderer.invoke('test:action',a),onWindowFullscreen:cb=>ipcRenderer.on('test:fullscreen',(_,v)=>cb(v))});`);
 const markup=fs.readFileSync(path.join(renderer,'index.html'),'utf8').match(/<div class="window-titlebar">[\s\S]*?<\/div>\s*<\/div>/)[0];
 const html=path.join(root,'test.html');
 fs.writeFileSync(html,`<link rel="stylesheet" href="file://${renderer}/styles.css"><body class="platform-darwin">${markup}<script src="file://${renderer}/window-controls.js"></script>`);
 const win=new BrowserWindow({show:false,width:900,height:600,webPreferences:{preload,contextIsolation:true,sandbox:true}});
 try{
  await win.loadFile(html);
  const run=s=>win.webContents.executeJavaScript(s);
  const geometry=await run(`Array.from(document.querySelectorAll('[data-window-action]'),b=>{const r=b.getBoundingClientRect();return [r.x,r.y,r.width,r.height,b.getAttribute('aria-label')];})`);
  assert.deepEqual(geometry.map(r=>r.slice(0,4)),[[16,19,14,14],[39,19,14,14],[62,19,14,14]]);
  assert(geometry.every(r=>r[4]));
  await run(`for(const b of document.querySelectorAll('[data-window-action]'))b.click()`);
  await new Promise(r=>setTimeout(r,30));assert.deepEqual(actions,['close','minimize','fullscreen']);
  await run(`document.hasFocus=()=>true;window.dispatchEvent(new Event('focus'))`);
  assert(await run(`document.querySelector('.mac-window-controls').classList.contains('is-focused')`));
  await run(`document.hasFocus=()=>false;window.dispatchEvent(new Event('blur'))`);
  assert.equal(await run(`document.querySelector('.mac-window-controls').classList.contains('is-focused')`),false);
  for(const fullscreen of [true,false]){
   win.webContents.send('test:fullscreen',fullscreen);await new Promise(r=>setTimeout(r,30));
   assert.equal(await run(`getComputedStyle(document.querySelector('.mac-window-controls')).display`),fullscreen?'none':'flex');
  }
  if(process.env.GWATCH_CHROME_SCREENSHOT) fs.writeFileSync(process.env.GWATCH_CHROME_SCREENSHOT,(await win.webContents.capturePage()).toPNG());
  console.log('Window chrome passed: reference geometry, accessible actions, focus and fullscreen.');
 }finally{win.destroy()}
}).then(()=>app.exit(0)).catch(e=>{console.error(e);app.exit(1)});
