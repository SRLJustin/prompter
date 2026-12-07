'use strict';
const fs=require('fs'),os=require('os'),path=require('path');
// Rewrites the capability table in docs/PROVIDERS.md from the providers' own `capabilities` and
// `missing` maps: run `node scripts/capability-table.js` after changing either.
const root=process.argv[2]||require('path').join(__dirname,'..');
const {createProviders,CAPABILITIES}=require(path.join(root,'src/server/providers'));
const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'cap-'));
const reg=createProviders({dataDir,store:{state:{customProviders:[{id:'custom-x',name:'Added endpoints',baseUrl:'https://llm.example.com/v1'}]},save(){}}});
const cli=reg.list.filter(p=>(p.kind||'cli')==='cli'), api=reg.list.filter(p=>p.kind==='api');
const esc=t=>String(t).replace(/\|/g,'\\|');
const name=p=>p.custom?'added endpoints':p.displayName.replace(/ API$/,'');
const rows=[`| Flag | Feature | ${cli.map(p=>p.displayName).join(' | ')} | API providers |`,`| --- | --- | ${cli.map(()=> '---').join(' | ')} | --- |`];
let pending=new Set();
for(const [k,what] of Object.entries(CAPABILITIES)){
  const cells=cli.map(p=>{ if(p.capabilities[k]) return 'yes'; const why=(p.missing||{})[k]; if(!why){pending.add(p.displayName);return 'no';} return 'no: '+esc(why); });
  const yes=api.filter(p=>p.capabilities[k]), no=api.filter(p=>!p.capabilities[k]);
  let c;
  if(!no.length) c='yes'; else {
    const by=new Map(); for(const p of no){const w=p.missing[k]||''; by.set(w,[...(by.get(w)||[]),name(p)]);}
    const nos=[...by].map(([w,ps])=> (yes.length||by.size>1? `${ps.join(', ')}: `:'')+esc(w)).join(' ');
    c= yes.length? `yes: ${yes.map(name).join(', ')}. No: ${nos}` : `no: ${nos}`;
  }
  rows.push(`| \`${k}\` | ${esc(what)} | ${cells.join(' | ')} | ${c} |`);
}
const p=path.join(root,'docs/PROVIDERS.md'); let s=fs.readFileSync(p,'utf8');
const a=s.indexOf('| Flag | Feature | Claude Code |'), b=s.indexOf('\n\nThe members behind each flag:');
if(a<0||b<0) throw new Error('anchors');
s=s.slice(0,a)+rows.join('\n')+s.slice(b);
fs.writeFileSync(p,s);
console.log('pending reasons:',[...pending].join(', ')||'none');
