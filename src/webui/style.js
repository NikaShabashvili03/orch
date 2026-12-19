// CSS of the dashboard. Light (warm off-white) and dark themes; one accent.
export const STYLE = String.raw`
:root{--bg:#faf9f5;--panel:#ffffff;--soft:#f3f1ea;--line:#e4e1d6;--text:#2b2a27;--mute:#7b786d;--accent:#c96442;--accent-soft:#f5e4dc;
--gemini:#3b7ddd;--codex:#2f9e6a;--claude:#d9922b;--ok:#2f9e6a;--bad:#c8473d;--warn:#c98a1b;--add:#e6f4ea;--del:#fbe9e7;--addt:#1d6b3d;--delt:#a8321f;
--mono:ui-monospace,SFMono-Regular,"Cascadia Mono",Consolas,Menlo,monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
:root[data-theme=dark]{--bg:#1f1e1b;--panel:#292824;--soft:#33312c;--line:#3d3b35;--text:#ebe8df;--mute:#9b978a;--accent:#e08a68;--accent-soft:#41312a;
--gemini:#6ea2f0;--codex:#58c48f;--claude:#e8b05a;--ok:#58c48f;--bad:#e3776d;--warn:#e0ac4a;--add:#1f3a2a;--del:#432622;--addt:#8fdcae;--delt:#f0a398}
*{box-sizing:border-box}html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--text);font:14px/1.45 var(--sans);display:flex;flex-direction:column}
header{display:flex;align-items:center;gap:18px;padding:0 18px;height:46px;border-bottom:1px solid var(--line);background:var(--panel);flex:none}
.brand{font-weight:650;letter-spacing:.2px}.brand b{color:var(--accent)}.proj{color:var(--mute);font-size:12.5px;max-width:30vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
nav{display:flex;gap:2px;margin-left:12px;height:100%}
nav button{background:none;border:0;border-bottom:2px solid transparent;color:var(--mute);font:inherit;padding:0 12px;cursor:pointer;height:100%}
nav button:hover{color:var(--text)}nav button.on{color:var(--text);border-color:var(--accent)}
.sp{flex:1}.live{font-size:12px;color:var(--mute);display:flex;align-items:center;gap:6px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--mute)}.dot.on{background:var(--ok)}
.ibtn{background:var(--soft);border:1px solid var(--line);color:var(--text);border-radius:6px;padding:3px 9px;cursor:pointer;font:inherit}
main{flex:1;min-height:0;overflow:hidden}.page{display:none;height:100%;overflow:auto;padding:18px}.page.on{display:block}
.split{display:none;height:100%}.split.on{display:flex}.split .l{width:340px;flex:none;overflow:auto;border-right:1px solid var(--line);background:var(--panel)}.split .r{flex:1;overflow:auto;padding:18px;min-width:0}
h2{font-size:15px;margin:0 0 10px}h3{font-size:12px;margin:16px 0 8px;color:var(--mute);text-transform:uppercase;letter-spacing:.5px;font-weight:600}
.card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:14px}
.item{padding:10px 14px;border-bottom:1px solid var(--line);cursor:pointer}.item:hover{background:var(--soft)}.item.on{background:var(--accent-soft)}
.item .t{font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.item .m{font-size:12px;color:var(--mute);display:flex;gap:8px;margin-top:2px;align-items:center}
.pill{display:inline-block;border-radius:10px;padding:0 8px;font-size:11.5px;line-height:18px;background:var(--soft);color:var(--mute);border:1px solid var(--line)}
.pill.done{color:var(--ok);border-color:var(--ok)}.pill.failed{color:var(--bad);border-color:var(--bad)}.pill.running{color:var(--accent);border-color:var(--accent)}.pill.stopped,.pill.skipped{color:var(--warn);border-color:var(--warn)}
.ag{font-weight:550}.ag.gemini{color:var(--gemini)}.ag.codex{color:var(--codex)}.ag.claude{color:var(--claude)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:12px;color:var(--mute);font-weight:600}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}.mono,code,pre{font-family:var(--mono);font-size:12.5px}
.kv{display:flex;gap:22px;flex-wrap:wrap;margin:8px 0}.kv div{display:flex;flex-direction:column}.kv b{font-size:18px;font-weight:600}.kv span{font-size:11.5px;color:var(--mute);text-transform:uppercase;letter-spacing:.4px}
.kv b .pill{text-transform:none;letter-spacing:0;font-weight:500;font-size:12px;color:inherit}
.mute{color:var(--mute)}.empty{padding:40px;text-align:center;color:var(--mute)}
.bar{height:10px;background:var(--soft);border-radius:5px;overflow:hidden;border:1px solid var(--line)}.bar i{display:block;height:100%;background:var(--accent)}
.bar i.hi{background:var(--bad)}.bar i.mid{background:var(--warn)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px}
svg text{fill:var(--mute);font:11px var(--sans)}.legend{display:flex;gap:14px;font-size:12px;color:var(--mute);margin:6px 0}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px}
input[type=search],select{background:var(--panel);border:1px solid var(--line);color:var(--text);border-radius:6px;padding:5px 9px;font:inherit}
#gwrap{position:relative;flex:1;min-width:0;background:var(--bg)}canvas{width:100%;height:100%;display:block}
#gtools{position:absolute;left:12px;top:12px;display:flex;gap:8px;z-index:2}#ghits{position:absolute;left:12px;top:50px;width:320px;max-height:60%;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:8px;display:none;z-index:2}
#ghits div{padding:6px 10px;border-bottom:1px solid var(--line);cursor:pointer;font-size:12.5px}#ghits div:hover{background:var(--soft)}
#note{width:42%;min-width:320px;max-width:640px;overflow:auto;padding:18px;border-left:1px solid var(--line);background:var(--panel)}
.md h1{font-size:19px;margin:.2em 0 .5em}.md h2{font-size:16px;margin:1em 0 .4em}.md h3{font-size:14px;color:var(--text);text-transform:none;letter-spacing:0}.md p{margin:.5em 0}.md ul{padding-left:20px;margin:.4em 0}
.md pre{background:var(--soft);padding:10px;border-radius:6px;overflow:auto}.md code{background:var(--soft);padding:1px 4px;border-radius:4px}.md pre code{background:none;padding:0}
.md blockquote{margin:.6em 0;padding:2px 12px;border-left:3px solid var(--accent);color:var(--mute)}.md a{color:var(--accent);cursor:pointer;text-decoration:none}.md a:hover{text-decoration:underline}
.fm{font-size:12px;color:var(--mute);background:var(--soft);border-radius:6px;padding:6px 10px;margin-bottom:10px}
.diff{font-family:var(--mono);font-size:12.5px;border:1px solid var(--line);border-radius:6px;overflow:auto;margin:6px 0 14px;background:var(--panel)}
.diff div{white-space:pre;padding:0 10px;min-height:1.45em}.diff .a{background:var(--add);color:var(--addt)}.diff .d{background:var(--del);color:var(--delt)}.diff .h{color:var(--accent);background:var(--soft)}.diff .f{color:var(--mute)}
.frow{display:flex;gap:10px;align-items:center;padding:5px 8px;border-radius:6px;cursor:pointer}.frow:hover,.frow.on{background:var(--soft)}.frow .add{color:var(--addt)}.frow .del{color:var(--delt)}
.tabs2{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}.tabs2 button{background:var(--soft);border:1px solid var(--line);color:var(--text);border-radius:14px;padding:2px 11px;cursor:pointer;font:inherit;font-size:12.5px}.tabs2 button.on{background:var(--accent);border-color:var(--accent);color:#fff}
`;
