import {describe, expect, it} from "vitest";
import {readAgentFooter, mergeAgentStatus, withFooter} from "../utils/agentUsage";
import type {AgentStatus} from "../utils/agentStatus";
const base:AgentStatus = {app:"codex",state:"working",source:"hook",since:1,sessionId:"old"};
describe("Agent footer telemetry",()=>{
  it("reads Codex working directory and thread name with custom context fields",()=>{
    const lines=["GPT-6.2-Sol low · ~ · Example title · Context 90% left · 475K window","← for agents · ? for shortcuts"];
    expect(readAgentFooter(lines,"codex")).toMatchObject({cwd:"~",title:"Example title",model:"GPT-6.2-Sol",effort:"low",percent:10,window:475000});
    expect(readAgentFooter(["Context 81% used"],"codex").percent).toBe(81);
    expect(readAgentFooter(["│ Context window: 90% left (49.2K used / 475K) │"],"codex")).toMatchObject({used:49200,window:475000});
    expect(readAgentFooter(["Context: 40,000 / 1,000,000"],"claude")).toMatchObject({used:40000,window:1000000});
  });
  it("preserves shell PID across state changes without holding on to a manual link after a real hook",()=>{
    const prev={...base,shellPid:123,manual:true};
    expect(mergeAgentStatus(prev,{...base,sessionId:undefined,source:"screen",state:"idle"})).toMatchObject({shellPid:123,manual:true,sessionId:"old"});
    expect(mergeAgentStatus(prev,base).manual).toBeUndefined();
    expect(mergeAgentStatus(prev,{...base,sessionId:"new"}).shellPid).toBe(123);
  });
  it("reads model, effort and remaining context from Codex footer",()=>{
    expect(readAgentFooter(["message", "gpt-6.3-astra high · 71% context left · /home/orca"],"codex"))
      .toEqual({model:"gpt-6.3-astra",effort:"high",percent:29});
    expect(readAgentFooter(["gpt-6.3-astra (xhigh) · Context: 41%"],"codex"))
      .toEqual({model:"gpt-6.3-astra",effort:"xhigh",percent:41});
  });
  it("ignores prose, offscreen lines and out-of-range percentages",()=>{
    expect(readAgentFooter(["The gpt-6.3-astra high model is fast", "context: 999%"],"codex")).toEqual({});
    expect(readAgentFooter(["gpt-6.3-astra high · 71% context left", ...Array(6).fill("")],"codex")).toEqual({});
    expect(readAgentFooter(["Sonnet 4.5 · Context usage: 30%"],"claude"))
      .toEqual({model:"Sonnet 4.5",percent:30});
  });
  it("preserves same-session telemetry across duplicate legacy status hooks",()=>{
    const prev = {...base,footer:{model:"gpt-6.3-astra",percent:12}};
    expect(mergeAgentStatus(prev,{...base,sessionId:undefined,since:10})).toBe(prev);
    expect(mergeAgentStatus(prev,{...base,state:"done",sessionId:undefined,since:11}))
      .toMatchObject({sessionId:"old",footer:prev.footer,since:11});
  });
  it("clears telemetry on explicit session or CLI change",()=>{
    const prev = {...base,footer:{model:"old",percent:80}};
    expect(mergeAgentStatus(prev,{...base,sessionId:"new"}).footer).toBeUndefined();
    expect(mergeAgentStatus(prev,{...base,app:"claude",sessionId:undefined}).sessionId).toBeUndefined();
  });
  it("updates telemetry without redundant state changes",()=>{
    const next=withFooter(base,["gpt-6.3-astra high · 71% context left"]);
    expect(next.footer?.percent).toBe(29);
    expect(withFooter(next,["gpt-6.3-astra high · 71% context left"])).toBe(next);
    expect(withFooter(next,["working..."])).toBe(next);
    expect(withFooter(next,["gemini-3-pro · model selected"]).footer).toEqual({model:"gemini-3-pro"});
  });
});
