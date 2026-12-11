import { describe, expect, it } from "vitest";
import {createFixedStepPresentation,lerpPresentationAngle,lerpPresentationValue} from "./fixed-step-presentation.js";

const dt=1/60;
const snapshot=(s:{ x:number; heading:number })=>({...s});
const blend=(a:ReturnType<typeof snapshot>,b:ReturnType<typeof snapshot>,i:number)=>({
  x:lerpPresentationValue(a.x,b.x,i),
  heading:lerpPresentationAngle(a.heading,b.heading,i),
});

describe("local fixed-step presentation",()=>{
  it("eliminates repeated visual poses at 120 Hz without changing the 60 Hz simulation",()=>{
    const state={x:0,heading:0}, poses=createFixedStepPresentation(state,snapshot,blend);
    let acc=0,ticks=0;
    const raw:number[]=[], rendered:number[]=[];
    for(let i=0;i<120;i++){
      acc+=dt/2;
      while(acc>=dt){
        state.x+=1;
        poses.capture(state);
        ticks++;
        acc-=dt;
      }
      raw.push(state.x);
      rendered.push(poses.sample(acc,dt).x);
    }
    expect(ticks).toBe(60);
    expect(raw.slice(5).some((x,i)=>x===raw[i+4])).toBe(true);
    expect(rendered.slice(5).every((x,i)=>Math.abs((x-rendered[i+4])-.5)<1e-8)).toBe(true);
    expect(state.x).toBe(60);
  });

  it("copies reused simulation state, handles catch-up, and never trails across a reset",()=>{
    const p={x:0,heading:179*Math.PI/180}, s=createFixedStepPresentation(p,snapshot,blend);
    p.x=4;p.heading=-179*Math.PI/180;s.capture(p);
    const half=s.sample(dt/2,dt);
    expect(Math.abs(half.heading)).toBeCloseTo(Math.PI);
    expect(half.x).toBe(2);
    p.x=8;s.capture(p);
    p.x=80;
    expect(s.sample(dt/2,dt).x).toBe(6);
    expect(s.sample(dt*5,dt).x).toBe(8);
    s.reset(p);
    expect(s.sample(0,dt).x).toBe(80);
    expect(s.sample(NaN,dt).x).toBe(80);
    expect(()=>s.sample(0,0)).toThrow(/positive/);
  });

  it.each([1 / 120, 0.011])("eliminates camera-player gap jitter across 60Hz ticks at frameDt=%f", (frameDt) => {
    const speed = 70;
    const state = { x: 0, heading: 0 };
    const poses = createFixedStepPresentation(state, snapshot, blend);
    let acc = 0;
    let camX = -6.15;
    const gaps: number[] = [];
    for (let f = 0; f < 240; f++) {
      acc += frameDt;
      while (acc >= dt) {
        state.x += speed * dt;
        poses.capture(state);
        acc -= dt;
      }
      const sampled = poses.sample(acc, dt);
      const k = 1 - Math.exp(-frameDt * 9.5);
      camX += (sampled.x - 6.15 - camX) * k;
      if (f >= 120) gaps.push(sampled.x - camX);
    }
    const maxDelta = Math.max(...gaps.slice(1).map((g, i) => Math.abs(g - gaps[i]!)));
    expect(maxDelta).toBeLessThan(1e-4);
  });
});
