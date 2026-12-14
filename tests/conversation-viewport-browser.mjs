// Standalone synthetic renderer benchmark; no real session, store, or network.
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'

const script = `
import {createApp, h, nextTick, ref, computed} from 'vue'
import ChatMessage from '/render/window/components/ChatMessage.vue'
import {useConversationViewport} from '/render/window/utils/useConversationViewport.js'
const layoutEnabled = new URLSearchParams(location.search).get('virtual') !== '0'
const tick = () => new Promise(resolve => setTimeout(resolve, 180))
const message = i => ({id:i,role:i%2?'user':'assistant',content:'Synthetic line '+i+'\\n\\n'+('paragraph '+i+' with **bold** and \\x60code\\x60\\n\\n').repeat(Math.abs(i)%12+1),tool_calls:i%2 ? [] : [{id:'tool-'+i,name:'fixture',args:'{}',result:'synthetic tool result',approvalStatus:'finished'}]})
createApp({setup(){
  const port=ref(null),sticky=ref(true), entries=ref(Array.from({length:300},(_,i)=>({index:i,message:message(i)})));
  const startPinned=ref(false);
  const v=useConversationViewport({entries,scrollport:()=>port.value,visible:ref(true),sticky,startPinned,pinned:computed(()=>[42])});
  window.bench=async()=>{
    const read=()=>({rows:document.querySelectorAll('.chat-message').length,nodes:document.querySelectorAll('*').length,heapMiB:Math.round(performance.memory.usedJSHeapSize/1048576),toolDetails:document.querySelectorAll('.tool-call-details').length});
    await tick(); const start=read();
    if(start.toolDetails!==0) throw Error('closed tool body mounted');
    const button=document.querySelector('.el-collapse-item__header');
    button.click(); await nextTick(); if(read().toolDetails!==1)throw Error('tool did not open');
    button.click(); await nextTick(); if(read().toolDetails!==0)throw Error('tool did not unmount');
    if(!layoutEnabled) return {start};
    sticky.value=false; v.reveal(170); await tick();
    const row=v.layout.value.positions.get(170); port.value.scrollTop=row.top+4; v.readScrollport();
    const before=port.value.scrollTop-v.layout.value.positions.get(170).top;
    await tick(); await tick();
    const measured=v.layout.value.positions.get(170).height;
    entries.value=entries.value.map(entry=>({ ...entry, message:{ ...entry.message } }));
    await tick();
    if(v.layout.value.positions.get(170).height!==measured)throw Error('same-size replacement lost measured height');
    await tick(); await tick();
    const mounted=[...document.querySelectorAll('[data-bench-id]')].map(el=>el.getBoundingClientRect()).sort((a,b)=>a.top-b.top);
    if(mounted.some((box,i)=>i>0 && mounted[i-1].bottom>box.top+1))throw Error('message boxes overlap: '+JSON.stringify([...document.querySelectorAll('[data-bench-id]')].slice(0,8).map(el=>[el.dataset.benchId,el.style.top,el.offsetHeight,v.layout.value.positions.get(Number(el.dataset.benchId)).height])));
    entries.value=[...Array.from({length:200},(_,j)=>({index:-200+j,message:message(-200+j)})),...entries.value];
    await tick(); const after=port.value.scrollTop-v.layout.value.positions.get(170).top;
    if(Math.abs(before-after)>3)throw Error('prepend lost visible row: '+before+' / '+after);
    for(const id of [10,220,40,299,0,130]) {if(!v.reveal(id))throw Error('unable to reveal '+id);await tick(); if(!document.querySelector('[data-bench-id="'+id+'"] .chat-message'))throw Error('target not mounted '+id);}
    const afterScrolling=read();
    startPinned.value=true; port.value.scrollTop=0; v.readScrollport();
    for(const id of [-300,-400,-500]) {
      entries.value=[{index:id,message:message(id)},...entries.value];
      await tick();
      if(port.value.scrollTop!==0 || !document.querySelector('[data-bench-id="'+id+'"] .chat-message')) throw Error('explicit jump did not stay at the earliest page');
    }
    startPinned.value=false;
    return {start, afterScrolling, anchorDelta:after-before, pinnedStart:port.value.scrollTop};
  };
  const view = row => h(ChatMessage,{message:row.message,index:row.index,isAutoApprove:true});
  return ()=>h('div',{ref:port,style:'height:760px;width:900px;overflow:auto;overflow-anchor:none',onScroll:()=>v.readScrollport()},layoutEnabled ? h('div',{style:{height:v.layout.value.total+'px',position:'relative'}},v.rows.value.map(row=>h('div',{key:row.id,'data-bench-id':row.id,ref:el=>v.setRow(row.id,el),style:{position:'absolute',top:row.top+'px',insetInline:0,display:'flow-root'}},[view(row)]))) : entries.value.map(view));
}}).mount('#app')
`
const server = await createServer({
  configFile: false,
  plugins: [
    vue(),
    {
      name: 'synthetic-viewport-fixture',
      configureServer(instance) {
        instance.middlewares.use('/viewport-fixture', (req, res) => {
          res.setHeader('content-type', 'text/html; charset=utf-8')
          res.end(
            '<div id="app"></div><script type="module" src="/viewport-fixture-module.js"></script>'
          )
        })
      },
      resolveId(id) {
        if (id === '/viewport-fixture-module.js') return id
      },
      load(id) {
        if (id === '/viewport-fixture-module.js') return script
      }
    }
  ],
  server: { host: '127.0.0.1', port: 19588, strictPort: true }
})
await server.listen()
console.log('Synthetic fixture: http://127.0.0.1:19588/viewport-fixture')
