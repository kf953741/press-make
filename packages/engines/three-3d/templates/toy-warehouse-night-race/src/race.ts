import { ContactBus, SplineRoadTrack } from "@pressmake/three-runtime";
import { KartDriftController, type KartDriftInput } from "@pressmake/three-runtime/kart-drift-physics";

export const DT = 1 / 60;
export const track = new SplineRoadTrack({
  closed: true, roadHalfWidth: 6.7, samplesPerSegment: 32,
  points: [[0,35],[21,35],[39,29],[49,14],[49,-12],[40,-33],[21,-40],
    [0,-40],[-18,-33],[-36,-42],[-53,-33],[-59,-10],[-55,16],[-39,34],[-21,35]]
    .map(([x,z]) => ({x,z,y:0.03})),
});
export const fleet = [
  { id:"player-kart", name:"你", color:"#ffc83d", number:7, station:0, lane:-2.05 },
  { id:"rival-22", name:"薄荷", color:"#42dbc4", number:22, station:5.1, lane:-.15 },
  { id:"rival-36", name:"果冻", color:"#fe6879", number:36, station:4.3, lane:2.05 },
  { id:"rival-51", name:"蓝莓", color:"#758cff", number:51, station:0, lane:2.05 },
];
export function angle(a:number) { return Math.atan2(Math.sin(a), Math.cos(a)); }

export function makeRace(bus:ContactBus, pads:ConstructorParameters<typeof KartDriftController>[0]["boostPads"], seed:number) {
  const cars = fleet.map((f,i) => new KartDriftController({
    track,bus,objectId:f.id,spawnS:f.station,spawnLateral:f.lane,boostPads:pads,
    vehicleHalfWidth:1.06, tuning:{topSpeed:i ? 0.67+i*0.035 : 0.85,accelRate:1.14,
      gripSteerRate:0.93,driftTurnRate:0.84,miniBoostThrust:1.25},
  }));
  const order:number[] = [];
  const times = [0,0,0,0];
  let tick = 0;
  let started = false;
  function rivalInput(index:number):KartDriftInput {
    const car = cars[index].state;
    const [near, ahead] = [2,8+car.speed*0.24].map(d => track.sampleAtS(car.trackS+d));
    const lane = fleet[index].lane * 0.88 + Math.sin(car.trackS*0.035+index+seed%19)*0.48;
    const goalX = ahead.centerX+ahead.rightX*lane;
    const goalZ = ahead.centerZ+ahead.rightZ*lane;
    const desired = Math.atan2(car.x-goalX, car.z-goalZ);
    const corner = Math.abs(angle(ahead.heading-near.heading));
    const targetSpeed = (20.5+index*1.55) / (1+corner*0.78);
    return {
      throttle:Math.max(0,Math.min(1,0.43+(targetSpeed-car.speed)*0.43)),
      brake:Math.max(0,Math.min(0.65,(car.speed-targetSpeed-1)*0.22)),
      steer:Math.max(-1,Math.min(1,-angle(desired-car.heading)*2.35)), drift:false,
    };
  }
  function standings() {
    return [...order,...cars.map((_,i)=>i).filter(i=>!order.includes(i))
      .sort((a,b)=> cars[b].state.lapProgress-cars[a].state.lapProgress || a-b)];
  }
  return {
    cars,order,times,standings,
    get tick(){ return tick; },
    get started(){ return started; },
    step(input:KartDriftInput) {
      tick++;
      if (input.throttle>0) started=true;
      if (!started) return;
      const crossings:{index:number; fraction:number}[]=[];
      cars.forEach((c,i)=>{
        if (order.includes(i)) return;
        const before=c.state.trackS;
        const state=c.step(i===0?input:rivalInput(i),DT);
        if(state.lap>1) {
          const fraction=(track.totalLength-before)/(track.totalLength-before+state.trackS);
          crossings.push({index:i,fraction});
        }
      });
      crossings.sort((a,b)=>a.fraction-b.fraction);
      for(const {index,fraction} of crossings) {
        order.push(index);
        times[index]=(cars[index].state.tick-1+fraction)*DT;
      }
    },
    reset() {
      cars.forEach(c=>c.reset());
      order.length=0;
      times.fill(0);
      tick=0;
      started=false;
    },
  };
}
