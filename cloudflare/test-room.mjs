import assert from 'node:assert/strict';
import { RemiRoom } from './src/index.js';

class FakeSocket {
  constructor(role, id, token, name) { this.out=[]; this.att={role,id,token,name,lastSeen:Date.now(),connectedAt:Date.now()}; }
  serializeAttachment(a) { this.att=structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.att); }
  send(s) { this.out.push(JSON.parse(s)); }
  close() {}
}
const data = { room: {
  code:'1ABCDE', n:4, hostId:'host-id', hostToken:'host-token-1234567890', hostName:'Host', formerHosts:{},
  players:{'player-id':{id:'player-id',name:'Guest',token:'player-token-1234567890',seat:2,connected:true}},
  lobby:[{id:'host-id',name:'Host',seat:0},{id:'player-id',name:'Guest',seat:2}],
  started:true, state:{G:{players:[{name:'Host',remote:false,peer:null},{name:'CPU1',remote:false,peer:null},{name:'Guest',remote:true,peer:'player-id'},{name:'CPU2',remote:false,peer:null}]},started:true,n:4,lobby:[]}
}};
const sockets=[new FakeSocket('host','host-id','host-token-1234567890','Host'),new FakeSocket('client','player-id','player-token-1234567890','Guest')];
const ctx={storage:{get:async k=>data[k],put:async(k,v)=>{data[k]=structuredClone(v)},setAlarm:async()=>{}},getWebSockets:()=>sockets};
const room=new RemiRoom(ctx,{});
await room.webSocketMessage(sockets[1],JSON.stringify({type:'pub',topic:'/liecar14/1ABCDE/h',payload:{t:'act',id:'spoofed-id',a:'draw'}}));
const forwarded=sockets[0].out.at(-1);
assert.equal(JSON.parse(forwarded.payload).id,'player-id','server must overwrite spoofed client identity');
await room.webSocketMessage(sockets[0],JSON.stringify({type:'pub',topic:'/liecar14/1ABCDE/__state',payload:{t:'state',state:{G:{players:[{name:'Host'}]},started:true,n:4},started:true,lobby:data.room.lobby}}));
assert.equal(data.room.state.G.players[0].name,'Host','host state must persist');
const oldHost=sockets[0];
await room.webSocketClose(oldHost,1000,'host left');
assert.equal(data.room.hostId,'host-id','host gets a reconnect grace period before migration');
assert.ok(data.room.hostDisconnectedAt,'host disconnect time must be recorded');
sockets.splice(0,1); // the old host socket is gone
data.room.hostDisconnectedAt=Date.now()-46000; // grace period (45 s) has passed
await room.alarm();
assert.equal(data.room.hostId,'player-id','connected player should become host after the grace period');
assert.equal(sockets[0].deserializeAttachment().role,'host','promoted socket role must change');
assert.equal(sockets[0].out.at(-1).t,'promote','promoted player must receive full state');
assert.equal(data.room.formerHosts['host-id'].seat,2,'previous host seat should become a reclaimable CPU seat');
console.log('PASS: sender identity enforcement, durable state storage, host-loss promotion, former-host seat recovery');
