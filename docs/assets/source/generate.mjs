// Draws the three animations in the README: ingest-flow.svg, stream-flow.svg and share-flow.svg.
// Run from anywhere: node docs/assets/source/generate.mjs
// It overwrites the SVGs in docs/assets, so change this file and not the SVGs. shapes.svg holds shared artwork it reads.
import fs from 'fs';
const f=(n,d=1)=>+n.toFixed(d);
const rng=s=>()=>(s=Math.imul(s^s>>>15,1|s)+0x6D2B79F5|0,((s^s>>>14)>>>0)/4294967296);
let base=fs.readFileSync(new URL('shapes.svg',import.meta.url),'utf8').replace(/\r/g,'').match(/<defs>([\s\S]*?)<\/defs>/)[1];
base=base.replace(/<g id="v3"[\s\S]*?<\/g><\/g>/,'').replace(/<clipPath id="(cv|sc)">.*?<\/clipPath>/g,'').replace(/<linearGradient id="(s3|w|ba|tl|ln)"[\s\S]*?<\/linearGradient>/g,'').replace(/<radialGradient id="(a3|bl|wa)"[\s\S]*?<\/radialGradient>/g,'');
base=base.replace('fill="#0D1424"','fill="#13265A"').replace(/(<g id="ci">[\s\S]*?)<use href="#lk" stroke="#fff"\/>/,'$1<use href="#lk" stroke="#fff" transform="rotate(-45) scale(1.5)"/>').replace('stroke="#9CC4FF" stroke-opacity=".45"','stroke="#9CC4FF" stroke-opacity=".9"');

// ---- isometric helpers. +x runs down-right, -y runs up-right, z is up. O = screen position of local 0,0,0
let O=[0,0];
const P=(x,y,z=0)=>[f(O[0]+.866*(x-y)),f(O[1]+.5*(x+y)-z)];
const M=(x,y)=>`matrix(.866 .5 -.866 .5 ${x} ${y})`;
const poly=(...p)=>'M'+p.map(q=>q.join(' ')).join('L')+'z';
let gid=0;
// extruded slab, two-tone sides
const slab=(x,y,w,h,d,r,top,L,R,edge='#fff',eo=.32,step=1)=>{const id='k'+gid++,a=(w+h)/4,c=.5+(w-h)/(2*(w+h));let s=`<defs><linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${-a}" y1="${a}" x2="${a}" y2="${-a}"><stop offset="${f(c-.03,3)}" stop-color="${L}"/><stop offset="${f(c+.03,3)}" stop-color="${R}"/></linearGradient><rect id="${id}r" x="${-w/2}" y="${-h/2}" width="${w}" height="${h}" rx="${r}"/></defs>`;
 for(let k=d;k>0;k-=step)s+=`<use href="#${id}r" transform="${M(x,f(y+k))}" fill="url(#${id})"/>`;
 return s+`<g transform="${M(x,y)}"><use href="#${id}r" fill="${top}"/><rect x="${-w/2+.6}" y="${-h/2+.6}" width="${w-1.2}" height="${h-1.2}" rx="${r}" fill="none" stroke="${edge}" stroke-opacity="${eo}" stroke-width="1.2"/></g>`};
const shadow=(x,y,rx,ry,c='sh',o=1)=>`<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="url(#${c})" opacity="${o}"/>`;
const rg=(id,c,a)=>`<radialGradient id="${id}"><stop stop-color="${c}" stop-opacity="${a}"/><stop offset=".45" stop-color="${c}" stop-opacity="${f(a*.35,2)}"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></radialGradient>`;
// extruded flat icon (its "up" stays screen-up, so it reads)
const icon3=(x,y,s,inner,n,side,top)=>{let o='';for(let k=0;k<=n;k++)o+=`<g transform="translate(${x} ${f(y-k)}) scale(${f(1.12*s,2)} ${f(.76*s,2)})" ${k==n?top:side}>${inner}</g>`;return o};
const LINK='<path d="M-3.5-6H-9a6 6 0 0 0 0 12h5.5M3.5-6H9A6 6 0 0 1 9 6H3.5M-6 0H6" transform="rotate(-24)"/>',CLOUD='<path d="M-8.5 10.5H9A7.2 7.2 0 0 0 10.2-3.8A10.3 10.3 0 0 0-9.3-4.2A7.4 7.4 0 0 0-8.5 10.5z"/>';
const st=(c,w=2.6)=>`fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"`;
const cube=(id,t,l,r,g)=>`<g id="${id}"><circle r="15" fill="url(#${g})"/><path fill="${t}" d="M0-7L6.1-3.5L0 0L-6.1-3.5z"/><path fill="${l}" d="M-6.1-3.5L0 0V7L-6.1 3.5z"/><path fill="${r}" d="M6.1-3.5L0 0V7L6.1 3.5z"/></g>`;
const cubes=cube('w0','#FFE9C4','#FFB56E','#D9743F','gw')+cube('w1','#FFC09A','#F9755F','#B83E58','gw')+cube('w2','#FFA3B4','#E3507F','#8F2C66','gw')+cube('b0','#EAF6FF','#9CCBFF','#4E86DB','gb')+cube('b1','#A9D6FF','#4F97FF','#2456B8','gb')+cube('b2','#7DB4FF','#2F6BE8','#1B3F92','gb')+cube('jk','#FF9A8C','#FF3D3D','#9E1626','gj')+rg('gw','#FF9A5C',.4)+rg('gb','#4F9DFF',.45)+rg('gj','#FF3030',.5);

const C75=Math.cos(75*Math.PI/180),S75=Math.sin(75*Math.PI/180);
// bytes: u = distance from the corner O. leg 'x' runs +x, leg 'y' turns up-right (with optional climb). Same seed+speeds => they turn the corner seamlessly
const PER=173.2;
const lanes=(leg,col,offs,u0,u1,seed,T,gap=27,sc=1,climb=0)=>{const r=rng(seed);let out='';offs.forEach((o,li)=>{const n=Math.floor(PER/gap),it=[];for(let i=0;i<n;i++)it.push([(i+.5+(r()-.5)*.55)*PER/n,Math.floor(r()*3),f((.62+r()*.5)*sc,2)]);
 const all=[];for(let k=Math.floor(u0/PER)-1;k*PER<u1;k++)for(const [s,c,z] of it){const u=s+k*PER;if(u>u0-PER-8&&u<u1+8)all.push([u,c,z])}
 all.sort((a,b)=>leg=='x'?a[0]-b[0]:b[0]-a[0]);
 const v=leg=='x'?[.866*PER,.5*PER]:[.866*PER,-(.5+climb)*PER];
 out+=`<g class="by" style="--v:translate(${f(v[0],2)}px,${f(v[1],2)}px);animation-duration:${T[li]}s">${all.map(([u,c,z])=>{const [x,y]=leg=='x'?P(o+u,o):P(o,o-u,climb*u);return `<use href="#${col}${c}" transform="translate(${x} ${y}) scale(${z})"/>`}).join('')}</g>`});return out};
let cid=0;
const clipX=(a,b,inner)=>{const id='x'+cid++;return `<clipPath id="${id}"><path d="M${f(a)} -50H${f(b)}V600H${f(a)}z"/></clipPath><g clip-path="url(#${id})">${inner}</g>`};
const strip=(leg,u0,u1,w,fill,o,climb=0,m0=1,m1=1)=>{const p=(s,u)=>leg=='x'?P(s*w*(u==u1?m1:m0)+u,s*w):P(s*w,s*w-u,climb*u);const q=[p(-1,u0),p(-1,u1),p(1,u1),p(1,u0)];return `<path d="${poly(...q)}" fill="${fill}" opacity="${o}"/><path d="M${q[0].join(' ')}L${q[1].join(' ')}M${q[3].join(' ')}L${q[2].join(' ')}" stroke="#fff" stroke-opacity=".2"/>`};
const streak=(leg,o,u0,u1,c,d,dur,climb=0)=>{const p=u=>leg=='x'?P(o+u,o):P(o,o-u,climb*u);return `<path class="sk" pathLength="100" d="M${p(u0).join(' ')}L${p(u1).join(' ')}" stroke="${c}" style="animation-duration:${dur}s;animation-delay:-${d}s"/>`};
// ---- open laptop: hinge along x at y=yb, lid leaning back at 75deg. screen(cw,ch) draws content centred on 0,0
const laptop=(xl,yb,W,D,h,{keys=[10,50],screen,pad=null,glow=''})=>{const Z=-5,[dx,dy]=P(xl+W/2,yb+D/2,Z),[hx,hy]=P(xl,yb+1,Z);
 const mat=(k)=>`matrix(.866 .5 ${f(-.866*C75,3)} ${f(.5*C75+S75,3)} ${f(hx+.8365*k)} ${f(hy-.224*k)})`;
 const n=14,mg=W*.055,pk=(W-2*mg)/n,rows=4,rh=keys[1]/rows;let d='';for(let j=0;j<rows;j++)for(let i=0;i<n;i++){if(j==3&&i>3&&i<10){if(i==4)d+=`M${f(-W/2+mg+i*pk)} ${f(-D/2+keys[0]+j*rh)}h${f(6*pk-2.2)}v${f(rh-2.2)}h-${f(6*pk-2.2)}z`;continue}d+=`M${f(-W/2+mg+i*pk)} ${f(-D/2+keys[0]+j*rh)}h${f(pk-2.2)}v${f(rh-2.2)}h-${f(pk-2.2)}z`}
 let lid='';for(let k=6;k>0;k--)lid+=`<rect transform="${mat(k)}" y="${-h}" width="${W}" height="${h}" rx="9" fill="${k==6?'#4A5064':'#262A36'}"/>`;
 return shadow(dx,f(dy+22),f(W*.95),f((W+D)*.32))+slab(dx,dy,W,D,10,11,'#171A23','#2C3140','#0F1118','#fff',.4)+
 `<g transform="${M(dx,dy)}"><rect x="${f(-W/2+mg-4)}" y="${f(-D/2+keys[0]-4)}" width="${f(W-2*mg+6)}" height="${f(keys[1]+6)}" rx="4" fill="#0B0C11"/><path d="${d}" fill="#2D3342"/>${glow}</g>`+
 lid+`<g transform="${mat(0)}"><rect y="${-h}" width="${W}" height="${h}" rx="9" fill="#0D0F15"/><rect x=".6" y="${-h+.6}" width="${W-1.2}" height="${h-1.2}" rx="8.500" fill="none" stroke="#fff" stroke-opacity=".42" stroke-width="1.200"/><g transform="translate(${W/2} ${-h/2})">${screen}</g></g>`};
const lidC=(xl,yb,W,h)=>[xl+W/2,yb+1-C75*h/2,-5+S75*h/2];
// movie on a screen: two shots swap every 3s. sc = scale of the 112x63 artwork
const movie=(sc,L)=>{const id='m'+cid++;return `<clipPath id="${id}"><rect x="${f(-56*sc)}" y="${f(-31.5*sc)}" width="${f(112*sc)}" height="${f(63*sc)}" rx="${f(7*sc)}"/></clipPath><g clip-path="url(#${id})"><g transform="scale(${sc})"><use href="#v1" class="l a"/><use href="#v2" class="l b"/><rect class="wv" x="-14" y="-32" width="30" height="64" fill="url(#wvg)"/></g></g><rect x="${f(-56*sc+.5)}" y="${f(-31.5*sc+.5)}" width="${f(112*sc-1)}" height="${f(63*sc-1)}" rx="${f(7*sc)}" fill="none" stroke="#fff" stroke-opacity=".25"/>
<g class="br" transform="translate(0 0)"><g transform="translate(${f(-46*sc)} ${f(25.5*sc)})"><path d="M0 0H${f(92*sc)}" stroke="#fff" stroke-opacity=".35" stroke-width="${f(1.7*sc)}" stroke-linecap="round"/><path class="pg" d="M0 0H${f(92*sc)}" stroke="#fff" stroke-width="${f(1.7*sc)}" stroke-linecap="round"/></g></g>`};
// memory chips on a working laptop's screen
const chips=(W,cols)=>{const n=cols.length/2,p=W/n;let o='';cols.forEach((c,i)=>{const col=i%n,x=f(-W/2+p*(col+.5)),y=i<n?-20:20,w=p*.6,h=25;let pins='';for(let k=0;k<4;k++)pins+=`M${f(x-w/2+w*(k+.5)/4)} ${y-h/2-4}v${h+8}`;
 o+=`<path d="${pins}" stroke="#4A5166" stroke-width="2.200"/><rect x="${f(x-w/2)}" y="${y-h/2}" width="${f(w)}" height="${h}" rx="4" fill="#1A1E2A" stroke="#fff" stroke-opacity=".28"/><rect class="ch" x="${f(x-w/2+5)}" y="${y-h/2+5}" width="${f(w-10)}" height="${h-10}" rx="2.500" fill="${c}" style="animation-delay:-${f(3-col*.2-(i<n?0:.1),2)}s"/>`});return o};
// ---- movie cards: true 3D poses sampled into matrix() keyframes. keys: [t,x,y,z,scale,tilt,opacity]
const ease=(k,p)=>k=='l'?p:k=='i'?p*p:k=='o'?1-(1-p)**2:p*p*(3-2*p);
const pose=(keys,t)=>{let i=keys.findIndex(k=>k[0]>=t);if(i<=0)return keys[i<0?keys.length-1:0].slice(1,7);const a=keys[i-1],b=keys[i],p=ease(b[7]||'s',(t-a[0])/(b[0]-a[0]));return [1,2,3,4,5,6].map(j=>a[j]+(b[j]-a[j])*p)};
const fly=(name,keys,dur=6)=>{const ts=new Set(keys.map(k=>k[0]));for(let t=0;t<=keys.at(-1)[0];t+=1.5)ts.add(t);ts.add(100);let K=`@keyframes ${name}{`,S=`@keyframes ${name}s{`,prev='';
 for(const t of [...ts].sort((a,b)=>a-b)){const [x,y,z,s,th,o]=pose(keys,t),c=Math.cos(th*Math.PI/180),n=Math.sin(th*Math.PI/180),q=P(x,y,z),g=P(x,y,-4);
  K+=`${f(t,2)}%{transform:matrix(${f(.866*s,3)},${f(.5*s,3)},${f(-.866*c*s,3)},${f((.5*c+n)*s,3)},${q[0]},${q[1]});opacity:${f(o,2)}}`;
  if(t%3==0||t==100||keys.some(k=>k[0]==t))S+=`${f(t,2)}%{transform:translate(${g[0]}px,${g[1]}px);opacity:${f(o*Math.max(0,1-th/40)*.8,2)}}`}
 return K+'}\n'+S+`}\n.${name}{animation:${name} ${dur}s linear infinite}.${name}s{animation:${name}s ${dur}s linear infinite}\n`};
const card=(name,k,inner,edge)=>`<g class="${name}s ${k}"><g transform="matrix(.7 .4 -.7 .4 0 0)"><use href="#sd"/></g></g><g class="${name} ${k}">${edge||`<g class="th ${k}" fill="#3A3F50">${[4,3,2,1].map(i=>`<rect x="${-56+i}" y="${-31.5+i}" width="112" height="63" rx="7"/>`).join('')}</g>`}${inner}<use href="#eg" stroke-width="1.400"/></g>`;
const wipe=(k,under,over,col)=>`<use href="#${under}"/><g class="w1 ${k}" clip-path="url(#fr)"><g class="w2 ${k}"><use href="#${over}"/></g></g><rect class="wl ${k}" x="-2" y="-34" width="4" height="68" rx="2" fill="${col}"/>`;
const wipeCss=(a,b,dur=6)=>`.w1{animation:w1 ${dur}s linear infinite}@keyframes w1{0%,${a}%{transform:translateX(-113px)}${b}%,100%{transform:none}}
.w2{animation:w2 ${dur}s linear infinite}@keyframes w2{0%,${a}%{transform:translateX(113px)}${b}%,100%{transform:none}}
.wl{opacity:0;animation:wl ${dur}s linear infinite}@keyframes wl{0%,${a}%{transform:translateX(-56px);opacity:0}${f(a+.6)}%,${f(b-.6)}%{opacity:1}${b}%,100%{transform:translateX(56px);opacity:0}}`;
// playback css; L = % at which a card lands on its screen (must be >50), off = delay of card a
const playCss=(L,off)=>{const e=f(L-50+1.5),b=f((L/100*6-off+6)%3-3,2);return `.th{animation:th 6s linear infinite}@keyframes th{0%,${L-14}%{opacity:1}${L-2}%,100%{opacity:0}}
.l{animation:l 6s linear infinite}@keyframes l{0%{opacity:1;transform:scale(1.05)}${e}%{opacity:1;transform:scale(1.06)}${f(e+.01,2)}%,${f(L-.01,2)}%{opacity:0;transform:none}${L}%{opacity:1;transform:none}100%{opacity:1;transform:scale(1.05)}}
.g{animation:g 6s linear infinite}@keyframes g{0%{opacity:1}${e+4}%,${L-10}%{opacity:0}${L+2}%,100%{opacity:1}}
.br{animation:br 3s linear infinite;animation-delay:${b}s}@keyframes br{0%{opacity:0}6%,90%{opacity:1}97%,100%{opacity:0}}
.pg{animation:pg 3s linear infinite;animation-delay:${b}s}@keyframes pg{0%{transform:scaleX(0)}100%{transform:scaleX(1)}}
.wv{animation:wv 3s ease-in-out infinite;animation-delay:${b}s}@keyframes wv{0%,10%{transform:translateX(-75px)}70%,100%{transform:translateX(80px)}}`};
const ring=(x,y,w,c,d,h=w)=>`<g transform="${M(x,y)}"><rect class="rg" x="${-w/2}" y="${-h/2}" width="${w}" height="${h}" rx="16" stroke="${c}" style="animation-delay:-${d}s"/></g>`;
const css=`text{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;fill:#EDEFF4;text-anchor:middle}
.n{font-size:21px;font-weight:500}.s{font-size:21px;fill:#A0A6B6}.big{font-size:56px;font-weight:600;letter-spacing:-1.5px;fill:url(#ti)}.f{font-size:19px;font-weight:600}.st{text-anchor:start}
.by{animation:by 1.5s linear infinite}@keyframes by{to{transform:var(--v)}}
.sk{fill:none;stroke-width:1.6;stroke-linecap:round;stroke-dasharray:14 200;stroke-dashoffset:15;animation:sk 1.5s linear infinite}@keyframes sk{to{stroke-dashoffset:-101}}
.rg{fill:none;stroke-width:2;opacity:0;animation:rg 3s linear infinite}@keyframes rg{0%{transform:scale(1);opacity:0}4%{opacity:.9}45%,100%{transform:scale(1.45);opacity:0}}
.pl{animation:pl 3s linear infinite}@keyframes pl{0%{opacity:.25}6%{opacity:1}55%,100%{opacity:.25}}
.bo{animation:bo 3s ease-in-out infinite}@keyframes bo{0%,100%{transform:none}50%{transform:translateY(-4px)}}
.ch{animation:ch 1.5s linear infinite}@keyframes ch{0%{opacity:.14}15%{opacity:1}80%,100%{opacity:.14}}`;
const wrap=(H,label,style,still,body)=>`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 ${H}" role="img" aria-label="${label}">
<style>${css}
${style}
@media (prefers-reduced-motion:reduce){*{animation-play-state:paused!important}${still}}</style>
<defs>${base}${cubes}${rg('bl','#3F8CFF',.5)}${rg('wa','#FF8A5C',.42)}<clipPath id="cv"><rect width="840" height="${H}" rx="16"/></clipPath>
<linearGradient id="wvg"><stop stop-color="#FFF1D6" stop-opacity="0"/><stop offset=".8" stop-color="#FFF1D6" stop-opacity=".3"/><stop offset="1" stop-color="#FFF1D6" stop-opacity="0"/></linearGradient>
<linearGradient id="ct" x2="0" y2="1"><stop stop-color="#fff"/><stop offset="1" stop-color="#8FC4FF"/></linearGradient>
<linearGradient id="tw" gradientUnits="userSpaceOnUse" x1="110" x2="520" y1="0" y2="0"><stop stop-color="#FFC58F"/><stop offset="1" stop-color="#F0508C"/></linearGradient><linearGradient id="tb" gradientUnits="userSpaceOnUse" x1="110" x2="730" y1="0" y2="0"><stop stop-color="#7CC4FF"/><stop offset=".5" stop-color="#5B8CFF"/><stop offset="1" stop-color="#7CC4FF"/></linearGradient></defs>
<g clip-path="url(#cv)"><path fill="#08090D" d="M0 0h840v${H}H0z"/><ellipse cx="420" cy="0" rx="560" ry="280" fill="url(#wh)"/><radialGradient id="gf"><stop offset=".2" stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient><mask id="gm"><ellipse cx="420" cy="${H/2+20}" rx="470" ry="270" fill="url(#gf)"/></mask><path mask="url(#gm)" fill="none" stroke="#fff" stroke-opacity=".05" d="${Array.from({length:34},(_,i)=>{const x=-900+i*52;return `M${x} 0l${f(H*1.732)} ${H}M${x+900} 0l-${f(H*1.732)} ${H}`}).join('')}"/>
${body}</g><rect x=".5" y=".5" width="839" height="${H-1}" rx="15.5" fill="none" stroke="#fff" stroke-opacity=".1"/>
</svg>`.replace(/(\.\d)00(?=["'\s,)a-zA-Z-])/g,'$1');
const linkTile=(x,y)=>shadow(x,y+30,96,46)+slab(x,y,84,84,16,17,'#2B2730','#3A3038','#1C1A22','#FFC9A0',.5)+`<g transform="${M(x,y)}"><rect class="pl" x="-36" y="-36" width="72" height="72" rx="12" fill="url(#wa)"/></g>`+icon3(x,y-2,1.75,LINK,6,st('#B85A3C',3),st('#FFE3C4',3));
const cloudTile=(x,y,d,up=0)=>shadow(x,y+30+up,96,46,'sh',up?.7:1)+slab(x,y,84,84,16,17,'#17223C','#22355F','#101A33','#9CC4FF',.6)+ring(x,y,84,'#8FC2FF',d)+`<g transform="${M(x,y)}"><rect class="pl" x="-36" y="-36" width="72" height="72" rx="12" fill="url(#bl)" style="animation-delay:-${d}s"/></g><g class="bo">${icon3(x,y-6,1.9,CLOUD,11,'fill="#2C62C9"','fill="url(#ct)"')}</g>`;
const LOCK=(open)=>`<path d="M-4-1v-4a4 4 0 0 1 8 0${open?'':'v4'}" fill="none" stroke-width="2.200" stroke-linecap="round"/><rect x="-7" y="-1.500" width="14" height="10" rx="2.600" stroke="none"/>`;
const lock3=(x,y,open,s=1.55)=>icon3(x,y,s,LOCK(open),6,`fill="#4F86E8" stroke="#4F86E8"`,`fill="#fff" stroke="#fff"`);
const block=(x,w,h,d,ic,ringC,rd,warm=0,y0=0)=>{const [X,Y]=P(x,y0,12);return shadow(X,Y+8,f((w+h)*.75),f((w+h)*.47),warm?'wa':'bl',1)+slab(X,Y,w,h,14,12,...(warm?['#4A2A33','#B4604F','#5E2E3C','#FFD9B8']:['#1B2A52','#3C66C4','#1C3572','#BFDCFF']),.8)+`<g transform="${M(X,Y)}"><rect class="rg" x="${-w/2}" y="${-h/2}" width="${w}" height="${h}" rx="12" stroke="${ringC}" style="animation-delay:-${rd}s"/></g>`+ic(X,Y)};
const hero=(x,y,a,b)=>`<text class="big st" x="${x}" y="${y}">${a}</text><text class="s st" x="${x+3}" y="${y+33}">${b}</text>`;
const lap=(x,y)=>`<text class="n" x="${x}" y="${y}">Laptop<tspan fill="#A0A6B6" font-weight="400"> · in memory</tspan></text>`;
const H0=42;
const save=(n,s)=>{fs.writeFileSync(new URL(`../${n}-flow.svg`,import.meta.url),s)};
// =================== 1. UPLOAD (12s story; cleaning on the laptop screen is the main act)
{O=[530,490];const D=12,off=2.2,pc=t=>f(t/D*100,2),W=320,h=206,yb=-100,XL=-365,xi=-296,xr=-168,K=-94,w=24,w2=15,L=237,m2=1.085,x0=-496.5,m1=1.13,z0=m1*(XL-x0);
const [lx,ly]=P(x0,0,z0),[cx,cy]=P(0,-L,m2*L),X=(...a)=>P(...a)[0],Y=(...a)=>P(...a)[1];
// a stream of bytes along pos(u,o), clipped per lane by clip(o)=[x0,y0,x1,y1]
const flow=(col,offs,seed,T,gap,sc,pos,u0,u1,clip)=>{const r=rng(seed),a=P(...pos(0,0)),b=P(...pos(PER,0)),v=[b[0]-a[0],b[1]-a[1]];let out='';offs.forEach((o,li)=>{const n=Math.floor(PER/gap),it=[];for(let i=0;i<n;i++)it.push([(i+.5+(r()-.5)*.5)*PER/n,Math.floor(r()*col.length),f((.65+r()*.5)*sc,2)]);
 const all=[];for(let k=Math.floor(u0/PER)-2;k*PER<u1;k++)for(const [q,c,z] of it){const u=q+k*PER;if(u>u0-PER-10&&u<u1+10)all.push([...P(...pos(u,o)),c,z])}all.sort((p,q)=>p[1]-q[1]);const c=clip(o),id='x'+cid++;
 out+=`<clipPath id="${id}"><path d="M${f(c[0])} ${f(c[1])}H${f(c[2])}V${f(c[3])}H${f(c[0])}z"/></clipPath><g clip-path="url(#${id})"><g class="by" style="--v:translate(${f(v[0],2)}px,${f(v[1],2)}px);animation-duration:${T[li]}s">${all.map(([x,y,c,z])=>`<use href="#${col[c]}" transform="translate(${x} ${y}) scale(${z})"/>`).join('')}</g></g>`});return out};
const band=(A,B,fill,o)=>{const a=A.map(p=>P(...p).join(' ')),b=B.map(p=>P(...p).join(' '));return `<path d="M${a.join('L')}L${[...b].reverse().join('L')}z" fill="${fill}" opacity="${o}"/><path d="M${a.join('L')}M${b.join('L')}" fill="none" stroke="#fff" stroke-opacity=".22"/>`};
const mix=['w0','jk','w1','w2','jk','w0','w1'],warm=['w0','w1','w2'],blue=['b0','b1','b2'],in3=[-14,0,14],T3=[1.5,2,1.5],out2=[-7,7],T2=[1.5,1.2];
const c=lidC(XL,yb,W,h);
const ci=[c[0]-12,c[1]-3,c[2]+12];const IN=[[0,x0+22,0,z0+8,.2,0,0],[2.5,x0+45,0,z0-20,.45,0,1],[8,XL+5,0,H0+10,.85,0,1,'i'],[11.5,xi,-6,H0+22,1.15,14,1,'l'],[18,...ci,1.95,75,1],[20.5,...ci,1.95,75,1],[23.5,...ci,1.95,75,0]];
const S0=9.75,OUT=[[0,...c,1.6,75,0],[2.5,...c,1.55,75,1],[5.5,...c,1.5,75,1],[13,K,0,H0+8,.78,0,1],[20,K,0,H0+8,.78,0,1],[25,0,-10,H0,.78,0,1,'i'],[35,0,-(L-45),m2*(L-45)+H0*.8,.7,0,1,'l'],[38,0,-L+4,m2*L+10,.2,0,0]];
// ---- the track list
const R=27,I={film:'<rect x="-9" y="-7" width="18" height="14" rx="2.500"/><path d="M-2-3l5 3-5 3z"/>',snd:'<path d="M-8-3h4l5-4.500v15l-5-4.500h-4zM5-3.500a5 5 0 0 1 0 7"/>',talk:'<path d="M-8-7H8v10H0l-5 5V3h-3z"/>',cc:'<rect x="-9" y="-7" width="18" height="14" rx="2.500"/><path d="M-5 3h5M3 3h2"/>',q:'<path d="M-4-4a4 4 0 1 1 5.500 4C0 .8 0 1.600 0 3M0 7v.2"/>',clip:'<path d="M6-2L-1 5a3.500 3.500 0 0 1-5-5l7-7a2.400 2.400 0 0 1 3.500 3.500L-2 3"/>'};
const rows=[['4K HDR video','film',1],['Audio','snd',1,1],['Other languages','snd',0],['Subtitles','cc',1,1],['Extra subtitles','cc',0],['Unknown codecs','q',0],['Hidden attachments','clip',0]];
const scan0=3.7,scan1=4.7,hw=147;let kI=0,rI=0,rowCss='';
const LG=[['English',0,5.3],['Svenska',5.3,6.9],['Espa\u00f1ol',6.9,8.4],['Fran\u00e7ais',8.4,D]];
LG.forEach(([,a,b],i)=>{rowCss+=`.lg${i}{animation-name:lg${i}}@keyframes lg${i}{${a?`0%,${pc(a)}%{opacity:0;transform:translateY(9px)}${pc(a+.2)}%`:'0%'}${b<D?`,${pc(b-.15)}%{opacity:1;transform:none}${pc(b)}%,100%{opacity:0;transform:translateY(-9px)}`:',100%{opacity:1;transform:none}'}}`});
const pick=`<rect x="-10" y="-9.500" width="121" height="19" rx="9.500" fill="#0A231C" stroke="#8FF5CB" stroke-width="1.300"/>${LG.map(([w],i)=>`<g class="T lg${i}"><text class="tr" style="font-size:17px;fill:#C9FFE9" x="2" y="6">${w}</text></g>`).join('')}<path d="M94-2.500l4.500 4.500 4.500-4.500" fill="none" stroke="#8FF5CB" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round"/>`;
const rowSvg=rows.map(([t,ic,keep,lang],i)=>{const y=(i-3)*R,op=2.35+i*.07,hit=scan0+(i+.5)/7*(scan1-scan0),n='r'+i;
 rowCss+=`.${n}{animation-name:${n}}.${n}o{animation-name:${n}o}@keyframes ${n}o{0%,${pc(hit)}%{opacity:0}${pc(hit+.12)}%,100%{opacity:1}}`;
 let tag;
 if(keep){const y2=(kI++-1)*R;rowCss+=`@keyframes ${n}{0%,${pc(op)}%{transform:translate(0,0) scale(.9,.2);opacity:0}${pc(op+.4)}%,${pc(9.0)}%{transform:translate(0,${y}px);opacity:1;animation-timing-function:cubic-bezier(.5,0,.2,1)}${pc(9.55)}%{transform:translate(0,${y2}px);opacity:1}${pc(9.75)}%{transform:translate(0,${y2}px);opacity:1;animation-timing-function:ease-in}${pc(10.05)}%,100%{transform:translate(0,${f(y2*.35)}px) scale(.62,.5);opacity:0}}`;
  tag='<path class="mk" d="M-6 0l4 4.500L6-5" stroke="#6BF0B4"/>'}
 else{const s0=5.0+.88*(3-rI++),dir=[-1,1,-1,1][rI-1];rowCss+=`@keyframes ${n}{0%,${pc(op)}%{transform:translate(0,0) scale(.9,.2);opacity:0}${pc(op+.4)}%,${pc(s0+.32)}%{transform:translate(0,${y}px);opacity:1;animation-timing-function:ease-out}${pc(s0+.44)}%{transform:translate(8px,${y}px);opacity:1;animation-timing-function:cubic-bezier(.5,0,.7,.6)}${pc(s0+.78)}%{transform:translate(-215px,${y+6}px) scale(.86);opacity:1;animation-timing-function:cubic-bezier(.3,.2,.8,.7)}${pc(s0+1.35)}%,100%{transform:translate(${-345+dir*10}px,${y+150}px) rotate(${-26+dir*7}deg) scale(.55);opacity:0}}
.${n}x{animation-name:${n}x}@keyframes ${n}x{0%,${pc(s0)}%{transform:scaleX(0)}${pc(s0+.25)}%,100%{transform:none}}`;
  tag='<path class="mk" d="M-5-5L5 5M5-5L-5 5" stroke="#FF8078"/>'}
 const [fl,sk]=keep?['#123B31','#4FE0A0']:['#5B1420','#FF5A52'];
 return `<g class="T ${n}"><rect x="${-hw+3}" y="-9" width="${2*hw}" height="24" rx="7" fill="#05060A" opacity=".8"/><rect x="${-hw}" y="-12" width="${2*hw}" height="24" rx="7" fill="#1E2434" stroke="#fff" stroke-opacity=".22"/><g class="T ${n}o"><rect x="${-hw}" y="-12" width="${2*hw}" height="24" rx="7" fill="${fl}" stroke="${sk}" stroke-width="1.500"/><g transform="translate(${hw-18} 0)">${tag}</g></g><g transform="translate(${-hw+20} 0)" class="ic">${I[ic]}</g><text class="tr" x="${-hw+40}" y="7">${t}</text>${lang?pick:''}${keep?'':`<path class="T ${n}x" style="transform-origin:${-hw+36}px 0" d="M${-hw+36} .500H${hw-36}" stroke="#FF5A52" stroke-width="2.600" stroke-opacity=".85" stroke-linecap="round"/>`}</g>`}).reverse().join('');
const [hx,hy]=P(XL,yb+1,-5),lm=`matrix(.866 .5 ${f(-.866*C75,3)} ${f(.5*C75+S75,3)} ${f(hx+.866*W/2+.866*C75*h/2)} ${f(hy+.5*W/2-(.5*C75+S75)*h/2)})`;
const style=`${fly('q',IN,D)}${fly('o',OUT,D)}${wipeCss(13.5,19.5,D)}
.T{animation-duration:${D}s;animation-timing-function:linear;animation-iteration-count:infinite;animation-delay:-${off}s}
.tr{font-size:20px;font-weight:600;text-anchor:start}.ic,.mk{fill:none;stroke:#fff;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}.mk{stroke-width:3}
.sc{animation-name:sc}@keyframes sc{0%,${pc(scan0-.15)}%{transform:translateY(-106px);opacity:0}${pc(scan0)}%{transform:translateY(-95px);opacity:1}${pc(scan1)}%{transform:translateY(95px);opacity:1}${pc(scan1+.15)}%,100%{transform:translateY(104px);opacity:0}}
.id{animation-name:id}@keyframes id{0%,${pc(1.7)}%{opacity:.9}${pc(2.3)}%,${pc(10.1)}%{opacity:0}${pc(10.9)}%,100%{opacity:.9}}
${rowCss}
.a{animation-delay:-${off}s}.b{animation-delay:${f(S0-off-D,2)}s}`;
const tx=(x,y,t,c)=>`<g transform="${M(...P(x,y,-5))}"><text class="f" style="font-size:21px;fill:${c}">${t}</text></g>`;
// arriving movie is a fat stack of layers (red = unwanted); leaving movie is slim
const fat=`<g>${[16,14,12,10,8,6,4,2].map((i,k)=>`<rect x="${-56+i}" y="${-31.5+i}" width="112" height="63" rx="7" fill="${['#B8322F','#4A5166','#C93B35','#B8322F','#59627A','#D8443C','#59627A','#4A5166'][k]}" stroke="#0A0B10" stroke-width=".8"/>`).join('')}</g>`;
save('ingest',wrap(548,'A movie flows from a download link into your laptop\u2019s memory. Cleaning keeps the 4K HDR video, audio and subtitles in the languages you pick, and removes other languages, extra subtitles, unknown codecs and hidden attachments. The slimmer movie is encrypted and flows up to cloud storage. No local storage is needed for the movie.',style,
`.T{animation-delay:-4.98s}.a{animation-delay:-.62s}.b{animation-delay:-3.85s}${rows.map((q,i)=>q[2]?'':`.r${i}x`).filter(Boolean).join(',')}{animation:none}`,
`${shadow(200,290,280,200,'wa',.42)}${shadow(660,330,260,230,'bl',.42)}
${laptop(XL,yb,W,155,h,{keys:[10,56],screen:`<rect x="-153" y="-96" width="306" height="192" rx="6" fill="#090B11"/>`})}
${band([[x0,-w,z0],[XL,-w],[xi-w,-w],[xi-w,yb+4]],[[x0,w,z0],[XL,w],[xi+w,w],[xi+w,yb+4]],'url(#tw)',.27)}
${band([[xr-w2,yb+4],[xr-w2,w2],[K,w2]],[[xr+w2,yb+4],[xr+w2,-w2],[K,-w2]],'#FFB07A',.27)}
${band([[K,-w2],[-w2,-w2],[-w2,-w2-L,m2*L]],[[K,w2],[w2,w2],[w2,w2-L,m2*L]],'url(#tb)',.27)}
${tx(-232,46,'Clean','#fff')}${tx(-98,46,'Encrypt','#A9D0FF')}
<linearGradient id="f1" gradientUnits="userSpaceOnUse" x1="${X(xi,-48)}" x2="${X(xi,-84)}" y1="0" y2="0"><stop stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient><mask id="n1" maskUnits="userSpaceOnUse" x="0" y="0" width="840" height="548"><path fill="url(#f1)" d="M0 0H840V548H0z"/></mask><linearGradient id="f2" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${Y(xr,-84)}" y2="${Y(xr,-52)}"><stop stop-color="#fff" stop-opacity="0"/><stop offset="1" stop-color="#fff"/></linearGradient><mask id="n2" maskUnits="userSpaceOnUse" x="0" y="0" width="840" height="548"><path fill="url(#f2)" d="M0 0H840V548H0z"/></mask>
<g mask="url(#n1)">${flow(mix,in3,7,T3,25,1,(u,o)=>[xi+o,o-u],0,110,o=>[X(xi,0),0,X(xi+o,yb+6),620])}</g>
${flow(mix,in3,7,T3,25,1,(u,o)=>[xi+o+u,o],XL-xi-20,20,o=>[X(XL,o),0,X(xi,0),620])}
${flow(mix,in3,7,T3,25,1,(u,o)=>[xi+o+u,o,-m1*(xi+o+u-XL)],x0-xi,XL-xi+20,o=>[lx+4,0,X(XL,o),620])}
<g mask="url(#n2)">${flow(warm,out2,15,T2,29,.9,(u,o)=>[xr+o,-o+u],-110,20,o=>[0,Y(xr+o,yb+6),840,Y(xr,0)])}</g>
${flow(warm,out2,15,T2,29,.9,(u,o)=>[xr+o+u,-o],-20,K-xr+20,o=>[0,Y(xr,0),X(K,0),620])}
${flow(blue,out2,21,T2,27,.95,(u,o)=>[o,o-u,m2*u],0,L,o=>[X(0,0),0,cx-4,620])}
${flow(blue,out2,21,T2,27,.95,(u,o)=>[o+u,o],K-20,20,o=>[X(K,0),0,X(0,0),620])}
${block(K,48,54,14,(x,y)=>lock3(x,y,0),'#A9D0FF',2.2)}
${card('q','a','<use href="#v1"/>',fat)}
<g transform="${lm}">${rowSvg}<clipPath id="ss"><rect x="-153" y="-96" width="306" height="192" rx="6"/></clipPath><g clip-path="url(#ss)"><g class="T sc"><rect x="-153" y="-34" width="306" height="34" fill="url(#sg)"/><path d="M-153 0H153" stroke="#fff" stroke-width="3" stroke-linecap="round"/></g></g></g>
<linearGradient id="sg" x2="0" y2="1"><stop stop-color="#BFE6FF" stop-opacity="0"/><stop offset="1" stop-color="#BFE6FF" stop-opacity=".45"/></linearGradient>
${card('o','b',wipe('b','v1','ci','#DCEBFF'))}
${linkTile(lx,ly)}${cloudTile(cx,cy,.05,220)}
<text class="n" x="${lx+6}" y="${ly-58}">Download link</text><text class="n" x="${cx}" y="${cy-58}">Cloud storage</text>
${hero(44,462,'0 GB','local storage needed')}<text class="n" x="690" y="508">All in memory</text>`))}
// =================== 2. STREAM
{O=[475,337];const W=290,D=168,h=168,yb=-108,sc=2.46,T=[1.5,1.2,2],off=1.4,L=58,X0=-350;const [cx,cy]=P(X0,0),c=lidC(-W/2,yb,W,h),B=-W/2-4;
const keys=[[0,X0+30,0,8,.2,0,0],[3,X0+45,0,H0*.6,.4,0,1],[12,X0+105,0,H0,.8,0,1,'l'],[22,B-8,0,H0,.8,0,1,'o'],[34,B-8,0,H0,.8,0,1],[44,-40,-20,H0+26,1.25,22,1],[L,...c,sc,75,1],[L+1.5,...c,sc,75,1],[L+1.51,...c,sc,75,0]];
const cd=(k,v)=>card('q',k,wipe(k,'ci',v,'#FFF1D6'));
const [gx,gy]=P(-W/2,yb+1,-5),G=(k,x,y)=>[f(gx+.8365*k+.866*x-.866*C75*y),f(gy-.224*k+.5*x+(.5*C75+S75)*y)],kf=-30,kb=9,gc=[[-9,-h-9],[W+9,-h-9],[W+9,-5],[-9,-5]],Fq=gc.map(p=>G(kf,...p)),Bq=gc.map(p=>G(kb,...p));
const glass=`<path d="${poly(...Fq)}" fill="#7DF0D0" fill-opacity=".05"/><path d="${poly(Fq[0],Fq[1],Bq[1],Bq[0])}" fill="#7DF0D0" fill-opacity=".13"/><path d="${poly(Fq[1],Fq[2],Bq[2],Bq[1])}" fill="#7DF0D0" fill-opacity=".08"/><g class="bx" fill="none" stroke="#7DF0D0" stroke-width="1.800" stroke-linejoin="round"><path d="${poly(...Fq)}"/><path d="M${Fq[0].join(' ')}L${Bq[0].join(' ')}L${Bq[1].join(' ')}L${Fq[1].join(' ')}M${Bq[1].join(' ')}L${Bq[2].join(' ')}L${Fq[2].join(' ')}" stroke-opacity=".7"/></g>`;
const shield=`<path transform="translate(626 42)" d="M0-11L9-7.500V0C9 6 5 9.500 0 12C-5 9.500-9 6-9 0V-7.500zM-4 0l3 3.500L4.500-3" fill="none" stroke="#7DF0D0" stroke-width="2.200" stroke-linecap="round" stroke-linejoin="round"/>`;
save('stream',wrap(470,'Encrypted bytes flow from cloud storage into your laptop, are decrypted and play in 4K HDR on its screen, inside a sandboxed player that cannot reach your files.',`.bx{animation:bx 3s ease-in-out infinite}@keyframes bx{0%,100%{opacity:.6}50%{opacity:1}}
${fly('q',keys)}${wipeCss(23,33)}${playCss(L,off)}
.a{animation-delay:-${off}s}.b{animation-delay:-${off+3}s}`,'.a{animation-delay:-.9s}.b{animation-delay:-4.7s}',
`${shadow(200,200,280,180,'bl',.42)}<g class="g a">${shadow(570,250,400,260,'a1')}</g><g class="g b">${shadow(570,250,400,260,'a2')}</g>
${strip('x',X0,-W/2,27,'url(#tb)',.18,0,0,0)}
${laptop(-W/2,yb,W,D,h,{keys:[10,60],screen:movie(sc,L),glow:`<g class="g a"><ellipse cx="0" cy="-84" rx="135" ry="80" fill="url(#a1)"/></g><g class="g b"><ellipse cx="0" cy="-84" rx="135" ry="80" fill="url(#a2)"/></g>`})}
<linearGradient id="fd" gradientUnits="userSpaceOnUse" x1="${O[0]+45}" x2="${O[0]+88}" y1="0" y2="0"><stop stop-color="#fff"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient><mask id="fm" maskUnits="userSpaceOnUse" x="0" y="0" width="840" height="470"><path fill="url(#fd)" d="M0 0H840V470H0z"/></mask>
<g mask="url(#fm)">${strip('x',-W/2,0,27,'url(#tw)',.3,0,0,1)}${strip('y',0,100,27,'#F0508C',.3)}${clipX(O[0],O[0]+100,lanes('y','w',[-15,0,15],0,104,33,T))}${clipX(P(B,0)[0],O[0],lanes('x','w',[-15,0,15],B,30,33,T))}</g>
${clipX(cx+4,P(B,0)[0],streak('x',-23,X0,B,'#BFE0FF',.2,1.2)+streak('x',23,X0,B,'#7DB8FF',.9,1.5)+lanes('x','b',[-15,0,15],X0,B,21,T))}
${glass}${block(B,46,68,14,(x,y)=>lock3(x,y,1),'#FFD9B0',2.9)}
${cd('b','v2')}${cd('a','v1')}
${cloudTile(cx,cy,1.4)}
<text class="n" x="${cx}" y="${cy-58}">Cloud storage</text>${shield}<text class="n st" x="643" y="49">Sandboxed player</text><text class="s st" style="font-size:18px" x="643" y="73">can’t reach your files</text>${hero(52,396,'4K HDR','straight from the cloud')}`))}
// =================== 3. SHARE
{O=[394,322];const T=[1.5,2,1.5],off=1.2,L=62,X0=-345,B=-219,o3=[-12,0,12],Y=-300,TW=172,TH=100,tz=17,xl=152,yb=-72,W=176,h=104,sT=1.42,sL=1.46;
const [cx,cy]=P(X0,0),[tx,ty]=P(0,Y),cL=lidC(xl,yb,W,h),cT=[0,Y,tz+TH/2];
const cP=lidC(-72,183,144,67).map((v,i)=>i==2?v+9:v),sP=.98;
const kE=[[0,X0+30,0,8,.2,0,0],[3,X0+42,0,H0*.6,.4,0,1],[8,X0+75,0,H0-4,.62,0,1,'l'],[25,-196,0,H0-8,.62,0,1,'l'],[30,-168,0,H0-10,.56,0,0,'l'],[100,-168,0,H0-10,.56,0,0]];
const leg=(via,c,sc,th)=>[[0,-34,0,H0-10,.5,0,0],[37,-34,0,H0-10,.5,0,0],[41,0,0,H0+4,.6,0,1],[52,...via,1],[L,...c,sc,th,1],[L+1.5,...c,sc,th,1],[L+1.51,...c,sc,th,0]];
const kT=leg([0,Y+120,H0+14,.8,12],cT,sT,90),kL=leg([xl+20,-8,H0+16,.85,16],cL,sL,75),kP=leg([0,118,H0+8,.75,14],cP,sP,75);
// three movies, two shots each
const pine=(x,y,s)=>`M${x} ${y}l${f(-3.2*s)} ${f(7*s)}h${f(1.6*s)}l${f(-3*s)} ${f(7*s)}h${f(9.2*s)}l${f(-3*s)} ${f(-7*s)}h${f(1.6*s)}z`;
const pines=(sd,y,s,n)=>{const q=rng(sd);let o='';for(let i=0;i<n;i++)o+=pine(f(-56+i*112/(n-1)),f(y+q()*6),f(s*(.8+q()*.6),2));return o};
const stars=(sd,n)=>{const q=rng(sd);let o='';for(let i=0;i<n;i++)o+=`<circle cx="${f(-55+q()*110)}" cy="${f(-30+q()*40)}" r="${f(.3+q()*.6,2)}"/>`;return `<g fill="#fff" opacity=".8">${o}</g>`};
const lg=(id,...c)=>`<linearGradient id="${id}" x2="0" y2="1">${c.map((k,i)=>`<stop offset="${f(i/(c.length-1),2)}" stop-color="${k}"/>`).join('')}</linearGradient>`;
const art=`${lg('n1','#050B24','#12306B','#2C6FB5')}${lg('n2','#02040F','#0B1A40')}${lg('n3','#04211F','#0B5A4C','#8FE3B0')}${lg('n4','#0B2A2C','#2E7F78','#F5D9A0')}${lg('pn','#FFD08A','#E8743F','#7A2350')}
<g id="v3" clip-path="url(#fr)"><path fill="url(#n1)" d="M-57-32H57V33H-57z"/>${stars(5,34)}<ellipse cx="12" cy="-4" rx="31" ry="6.500" transform="rotate(-16 12 -4)" fill="none" stroke="#FFE2B0" stroke-width="2" opacity=".75"/><circle cx="12" cy="-4" r="16" fill="url(#pn)"/><path d="M-18.500 3.500C-6 8 28 0 42.500-12" fill="none" stroke="#FFE2B0" stroke-width="2.200"/><path fill="#081634" d="M-57 33V22C-40 15-24 24-8 21S30 14 57 23V33z"/></g>
<g id="v4" clip-path="url(#fr)"><path fill="url(#n2)" d="M-57-32H57V33H-57z"/>${stars(9,40)}<circle cx="-20" cy="-8" r="12" fill="#3F8CFF"/><path d="M-31-11c5-5 9 1 13-2s5-6 8-4M-29 0c6-3 10 2 17-2" fill="none" stroke="#BFF0D0" stroke-width="2.600" stroke-linecap="round" opacity=".8"/><path fill="#9AA6BF" d="M-57 33V17C-30 9 10 8 57 18V33z"/><ellipse cx="22" cy="21" rx="11" ry="2.600" fill="#6B7690"/><ellipse cx="-24" cy="25" rx="8" ry="2" fill="#6B7690"/></g>
<g id="v5" clip-path="url(#fr)"><path fill="url(#n3)" d="M-57-32H57V33H-57z"/>${stars(3,22)}<path d="M-57-8C-34-26-16 2 8-14S40-24 57-16V-4C40-12 26 2 8-2S-32-8-57 6z" fill="#6BF0B4" opacity=".45"/><path fill="#0A3B38" d="${pines(4,8,1.1,12)}M-57 20H57V33H-57z"/><path fill="#041A1C" d="${pines(8,14,1.35,10)}M-57 30H57V33H-57z"/></g>
<g id="v6" clip-path="url(#fr)"><path fill="url(#n4)" d="M-57-32H57V33H-57z"/><circle cx="20" cy="-3" r="8" fill="#FFF1CF"/><path fill="#1E5A5C" d="M-57 12L-34-14L-18 2L-4-10L22 12z"/><path fill="#E9F7F2" d="M-34-14l-7 8 4-1 3 3 4-4 4 1zM-4-10l-5 5 4 0 2 2 3-3 4 1z"/><path fill="#16474D" d="M-57 12H57V33H-57z"/><path d="M8 17H32M12 22H28M4 27H36" stroke="#FFE9BE" stroke-width="1.600" stroke-linecap="round" opacity=".7"/></g>`;
const bd=(L/100*6-off+6)%3-3;
const show=(sc,A,B2,k1,k2,dl)=>movie(sc,L).replace('#v1" class="l a"',`#${A}" class="l ${k1}"`).replace('#v2" class="l b"',`#${B2}" class="l ${k2}"`).replace(/class="(wv|pg|br)"/g,`class="$1" style="animation-delay:${f(bd-dl,2)}s"`);
const tick=(s=1.5)=>(x,y)=>icon3(x,y,s,'<path d="M-7 0l5 5.5L8-6"/>',5,st('#A5483F',3.6),st('#fff',3.6));
const wifi=(x,y)=>icon3(x,y+3,1.5,'<path d="M-11-4a16 16 0 0 1 22 0M-6.500 1a9.500 9.500 0 0 1 13 0"/><circle cy="6" r="1.200"/>',5,st('#A5483F',3.2),st('#fff',3.2));
const NET=['<path d="M-11-4a16 16 0 0 1 22 0M-6.500 1a9.500 9.500 0 0 1 13 0"/><circle cy="6" r="1.200"/>','<path d="M-8 6L0-7L8 6z"/><circle cx="-8" cy="6" r="2.200"/><circle cy="-7" r="2.200"/><circle cx="8" cy="6" r="2.200"/>','<circle r="10"/><path d="M-10 0H10M0-10C-6-4-6 4 0 10M0-10C6-4 6 4 0 10"/>'],nd=i=>`style="animation-delay:-${f((6.5-i*2)%6,1)}s"`;
const nets=(x,y)=>NET.map((d,i)=>`<g class="nw" ${nd(i)}>${icon3(x,y+1,1.2,d,5,st('#A5483F',3),st('#fff',3))}</g>`).join('');
const split=(x,y)=>icon3(x,y,1.45,'<path d="M-10 0H9M-4 0L7-8M-4 0L7 8"/>',5,st('#A5483F',3.4),st('#fff',3.4));
const pills=(x0,y)=>{let x=x0;return ['Wi-Fi','Tailscale','Public'].map((t,i)=>{const w=[96,118,96][i],o=`<g transform="translate(${x} ${y})"><rect width="${w}" height="34" rx="17" fill="#171A23" stroke="#fff" stroke-opacity=".22"/><rect class="nw" ${nd(i)} width="${w}" height="34" rx="17" fill="#B4604F" stroke="#FFD9B8"/><g transform="translate(20 17) scale(.72)" ${st('#fff',2.6)}>${NET[i]}</g><text class="st" style="font-size:18px;font-weight:500" x="34" y="23.500">${t}</text></g>`;x+=w+8;return o}).join('')};
// signing in: once per 12s loop each screen asks first. dW = clock of that screen's skipped movie, lS = clock that is 0 when its sign-in starts
const dW=[0,1,2].map(i=>((off+i-[0,9,6][i])%12+12)%12),lS=dW.map(d=>((d-L/100*6)%12+12)%12),ld=i=>`style="animation-delay:-${f(lS[i],2)}s"`;
const sign=(i,sc)=>{const pw=i>0,y=pw?-13:0,z=pw?1.15:1.9;return `<g class="lo" ${ld(i)}><g transform="scale(${sc})"><rect x="-56" y="-31.5" width="112" height="63" rx="7" fill="url(#sg)"/>
<g transform="translate(0 ${y}) scale(${z})"><g class="l0" ${ld(i)} fill="#fff" stroke="#fff">${LOCK(0)}</g><g class="l1" ${ld(i)} fill="#7DF0D0" stroke="#7DF0D0">${LOCK(1)}</g></g>${pw?`<rect x="-41" y="4" width="82" height="19" rx="6" fill="#05070D" stroke="#8FA3CC" stroke-width="1.300"/><rect class="l1" ${ld(i)} x="-41" y="4" width="82" height="19" rx="6" fill="#123A35" stroke="#7DF0D0" stroke-width="1.800"/>${[0,1,2,3,4,5].map(k=>`<circle class="d${k}" ${ld(i)} cx="${-27.5+k*11}" cy="13.500" r="3.300" fill="#fff"/>`).join('')}`:''}</g></g>`};
const loCss=`.hd{animation:hd 12s linear infinite}@keyframes hd{0%,49.99%{opacity:0}50%,100%{opacity:1}}
.lo{animation:lo 12s linear infinite}@keyframes lo{0%,25%{opacity:1}25.01%,97.5%{opacity:0}100%{opacity:1}}
.l0{animation:l0 12s linear infinite}@keyframes l0{0%,12%{opacity:1}12.8%,90%{opacity:0}90.01%,100%{opacity:1}}
.l1{animation:l1 12s linear infinite}@keyframes l1{0%,12%{opacity:0}12.8%,90%{opacity:1}90.01%,100%{opacity:0}}
${[0,1,2,3,4,5].map(k=>{const a=3.4+k*1.2;return `.d${k}{animation:d${k} 12s linear infinite}@keyframes d${k}{0%,${f(a,2)}%{opacity:0}${f(a+.3,2)}%,90%{opacity:1}90.01%,100%{opacity:0}}`}).join('')}`;
// the movie that would have landed during the sign-in stays home
const hide={a:0,d:1,e:2},mc=(n,k,v)=>{const c=cd(n,k,v);return k in hide?`<g class="hd" style="animation-delay:-${f(dW[hide[k]],2)}s">${c}</g>`:c};
const plane=(k)=>`matrix(.866 .5 0 1 ${f(P(-TW/2,Y,tz)[0]+.866*k)} ${f(P(-TW/2,Y,tz)[1]-.5*k)})`;
let tv=shadow(tx,ty+26,150,70)+slab(tx,ty,150,62,12,14,'#2B2730','#3A3038','#1C1A22','#FFC9A0',.45);
{const [a,b]=P(0,Y,8);tv+=slab(a,b,64,20,5,5,'#1A1C25','#343A4B','#12141B','#fff',.3)+`<path transform="${plane(2)}" d="M${TW/2-9} -4h18v16h-18z" fill="#2A2F3D"/>`}
for(let k=7;k>0;k--)tv+=`<rect transform="${plane(k)}" y="${-TH}" width="${TW}" height="${TH}" rx="6" fill="${k==7?'#4A5064':'#262A36'}"/>`;
tv+=`<g transform="${plane(0)}"><rect y="${-TH}" width="${TW}" height="${TH}" rx="6" fill="#0D0F15" stroke="#fff" stroke-opacity=".45" stroke-width="1.200"/><g transform="translate(${TW/2} ${-TH/2})">${show(sT,'v1','v2','a','b',0)}${sign(0,sT)}</g></g>`;
const chev=[0,1,2,3].map(i=>`<path class="cv" style="animation-delay:-${f(1.5-i*.18,2)}s" d="M${-27+i*16} 31l7 6-7 6"/>`).join('');
const x0=-148,x1=-42,y0=-40,y1=34,TH2=138,DW=x1-x0,DD=y1-y0,face=(o,sy)=>`matrix(.866 ${sy} 0 1 ${o[0]} ${o[1]})`;
const fan=(x,y,R,d)=>`<g transform="translate(${x} ${y})"><circle r="${R}" fill="#0B0D14" stroke="#8C7BFF" stroke-width="2"/><g class="fn" style="animation-duration:${d}s">${[0,60,120,180,240,300].map(a=>`<path transform="rotate(${a})" d="M0-3C${f(R*.5)} ${f(-R*.35)} ${f(R*.55)} ${f(-R*.75)} ${f(R*.2)} ${f(-R*.86)}C${f(-R*.05)} ${f(-R*.7)} 0 ${f(-R*.4)} 0-3z" fill="#5A5490"/>`).join('')}</g><circle r="${f(R*.2)}" fill="#A99CFF"/></g>`;
const ram=['#5F95FF','#8C7BFF','#E85C8C','#FFB07A'].map((c,i)=>`<g transform="translate(${59+i*9.5} 17)"><rect width="6.500" height="44" rx="1.500" fill="#1C2130" stroke="#fff" stroke-opacity=".25" stroke-width=".7"/><rect class="ch" x="1.200" y="2" width="4.100" height="40" rx="1" fill="${c}" style="animation-delay:-${f(1.5-i*.18,2)}s"/></g>`).join('');
const [sx,sy]=P((x0+x1)/2,(y0+y1)/2,0);
const tower=`${shadow(sx,sy+10,130,72)}<path d="${poly(P(x0,y0,TH2),P(x1,y0,TH2),P(x1,y1,TH2),P(x0,y1,TH2))}" fill="#2B3040" stroke="#fff" stroke-opacity=".35" stroke-linejoin="round"/>
<g transform="${M(...P((x0+x1)/2,(y0+y1)/2,TH2))}"><path d="${[0,1,2,3,4,5,6].map(i=>`M${-36+i*12}-22V22`).join('')}" stroke="#11141C" stroke-width="5" stroke-linecap="round"/></g>
<g transform="${face(P(x0,y1,TH2),.5)}"><rect width="${DW}" height="${TH2}" fill="#1B1F2B"/><rect x="6" y="7" width="${DW-12}" height="${TH2-14}" rx="5" fill="#0A0C13" stroke="#8C7BFF" stroke-opacity=".55" stroke-width="1.200"/>${fan(31,38,20,1.5)}${ram}<rect x="13" y="72" width="80" height="20" rx="4" fill="#1C2130" stroke="#fff" stroke-opacity=".25"/><rect class="ch" x="18" y="79" width="70" height="5" rx="2.500" fill="#FF8F6B"/><g transform="translate(53 112) scale(1.35)" fill="#8FC2FF" stroke="#8FC2FF">${LOCK(1)}</g><path d="M12 12h26L16 90h-4z" fill="#fff" opacity=".05"/></g>
<g transform="${face(P(x1,y1,TH2),-.5)}"><rect width="${DD}" height="${TH2}" fill="#12151E"/><rect x=".5" y=".5" width="${DD-1}" height="${TH2-1}" fill="none" stroke="#fff" stroke-opacity=".2"/><circle cx="${DD/2}" cy="24" r="8" fill="none" stroke="#FFB07A" stroke-width="2.200" class="pl"/><path d="M${DD/2-14} 46h28M${DD/2-14} 54h28M${DD/2-14} 62h28" stroke="#fff" stroke-opacity=".16" stroke-width="2.500" stroke-linecap="round"/><rect x="${y1-25}" y="${TH2-34}" width="50" height="34" rx="4" fill="#FF8F6B" fill-opacity=".28" stroke="#FFB07A" stroke-opacity=".7"/></g>`;
const outClip=`<clipPath id="oc"><path d="${poly(P(x1,25,-16),P(x1,25,26),P(x1,-25,26),P(120,-25,26),P(120,25,-16))}"/></clipPath>`;
const cd=(n,k,v)=>card(n,k,`<use href="#${v}"/>`);
const [ph,pv]=P(-72,184,4),pm=k=>`matrix(.866 .5 ${f(-.866*C75,3)} ${f(.5*C75+S75,3)} ${f(ph+.8365*k)} ${f(pv-.224*k)})`,[psx,psy]=P(0,184,4);
let phone=shadow(psx,psy+14,92,48)+slab(psx,psy,50,22,4,8,'#1A1C25','#343A4B','#12141B','#fff',.35);
for(let k=4;k>0;k--)phone+=`<rect transform="${pm(k)}" y="-67" width="144" height="67" rx="13" fill="${k==4?'#6A728C':'#343A4A'}"/>`;
phone+=`<g transform="${pm(0)}"><rect y="-67" width="144" height="67" rx="13" fill="#0D0F15" stroke="#fff" stroke-opacity=".55" stroke-width="1.300"/><circle cx="8.500" cy="-33.500" r="2.200" fill="#2C3346"/><g transform="translate(72 -33.500)">${show(sP,'v5','v6','e','f',2)}${sign(2,sP)}</g></g>`;
const down=(()=>{const q=rng(12);let out='';o3.forEach((o,li)=>{const n=6,all=[];for(let i=0;i<n;i++){const u=(i+.5+(q()-.5)*.5)*PER/n,c=Math.floor(q()*3),z=f((.62+q()*.5)*.85,2);for(const k of [-1,0])all.push([u+k*PER,c,z])}all.sort((a,b)=>a[0]-b[0]);out+=`<g class="by" style="--v:translate(${f(-.866*PER,2)}px,${f(.5*PER,2)}px);animation-duration:${T[li]}s">${all.map(([u,c,z])=>{const [x,y]=P(o,u);return `<use href="#w${c}" transform="translate(${x} ${y}) scale(${z})"/>`}).join('')}</g>`});return out})();
const toPhone=`<path d="${poly(P(-22,20),P(-22,165),P(22,165),P(22,20))}" fill="url(#tw)" opacity=".26"/><path d="M${P(-22,20).join(' ')}L${P(-22,165).join(' ')}M${P(22,20).join(' ')}L${P(22,165).join(' ')}" stroke="#fff" stroke-opacity=".2"/>${clipX(P(0,130)[0],O[0]+10,down)}`;
save('share',wrap(606,'Encrypted bytes flow from cloud storage into your computer, are decrypted and forwarded. A TV, another computer and a phone each play a different movie. The TV unlocks first; the others sign in with a code or password, over Wi-Fi, Tailscale or a public address.',`.nw{animation:nw 6s linear infinite}@keyframes nw{0%{opacity:0}3%,31%{opacity:1}34%,100%{opacity:0}}
${fly('en',kE)}${fly('q',kT)}${fly('r',kL)}${fly('p',kP)}
${playCss(L,off)}
${loCss}
.fn{animation:fn 1.5s linear infinite}@keyframes fn{to{transform:rotate(360deg)}}
${['a','b','c','d','e','f'].map((k,i)=>`.${k}{animation-delay:-${f(off+(i%2)*3+Math.floor(i/2),2)}s}`).join('')}`,'.a,.c,.e{animation-delay:-.75s}.b,.d,.f{animation-delay:-5s}.hd,.lo{animation:none}.lo{opacity:0}',
`${shadow(130,190,260,170,'bl',.42)}${shadow(700,120,260,200,'a1',.6)}${shadow(690,430,260,190,'bl',.4)}<defs>${art}${lg('sg','#26345C','#10162A')}</defs>
${strip('x',X0,x0+20,22,'url(#tb)',.18,0,0,0)}${tv}
${clipX(cx+4,P(x0+30,0)[0],streak('x',-18,X0,x0,'#BFE0FF',.2,1.2)+lanes('x','b',o3,X0,x0+40,21,T,27,.9))}${tower}
${outClip}${strip('x',x1,xl,22,'url(#tw)',.26,0,0,0)}${strip('y',22,-Y-34,22,'#FF8F6B',.2)}
${clipX(O[0],P(0,Y+30)[0],streak('y',-18,0,270,'#FFE0B8',.3,1.5)+lanes('y','w',o3,0,280,33,T,30,.85))}
<g clip-path="url(#oc)">${clipX(0,O[0],lanes('x','w',o3,x1-20,20,33,T,30,.85))}</g>
${laptop(xl,yb,W,112,h,{keys:[8,40],screen:show(sL,'v3','v4','c','d',1)+sign(1,sL)})}
${clipX(O[0],P(xl,0)[0],streak('x',-18,0,xl,'#FFE0B8',.8,1.2)+lanes('x','w',o3,0,xl,33,T,30,.85))}
${toPhone}${block(0,56,56,14,split,'#FFD9B0',1.6,1)}${block(xl,38,54,14,nets,'#FFD9B0',1.1,1)}
${(()=>{const [x,y]=P(0,Y+58,12);return shadow(x,y+8,66,41,'wa')+slab(x,y,54,34,14,12,'#4A2A33','#B4604F','#5E2E3C','#FFD9B8',.8)+icon3(x,y+1,1.2,NET[0],5,st('#A5483F',3),st('#fff',3))})()}
${(()=>{const [x,y]=P(0,84,12);return shadow(x,y+8,66,41,'wa')+slab(x,y,54,38,14,12,'#4A2A33','#B4604F','#5E2E3C','#FFD9B8',.8)+nets(x,y)})()}${phone}
${['a','b','c','d','e','f'].map(k=>mc('en',k,'ci')).join('')}${mc('r','d','v4')}${mc('r','c','v3')}${mc('q','b','v2')}${mc('q','a','v1')}${mc('p','f','v6')}${mc('p','e','v5')}
${cloudTile(cx,cy,1.2)}

${hero(40,534,'Home or away','Only people you let in')}${pills(474,549)}`))}
