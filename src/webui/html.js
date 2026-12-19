// The single page. The server fills __PROJECT__; the token stays in the URL (?t=) and is read by the client.
import { STYLE } from './style.js';
import { CLIENT } from './client.js';

export const INDEX_HTML = `<!doctype html>
<html lang="en" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>orc · __PROJECT__</title><style>${STYLE}</style></head>
<body>
<header><span class="brand"><b>orc</b> dashboard</span><span class="proj mono" id="proj"></span>
<nav><button data-tab="workflows">Workflows</button><button data-tab="vault">Vault</button><button data-tab="stats">Stats</button><button data-tab="limits">Limits</button><button data-tab="diffs">Diffs</button></nav>
<span class="sp"></span><span class="live"><i class="dot" id="dot"></i><span id="livet">connecting</span></span><button class="ibtn" id="theme">Dark</button></header>
<main>
<div class="split" id="p-workflows"><div class="l" id="wf-list"></div><div class="r" id="wf-detail"></div></div>
<div class="split" id="p-vault"><div id="gwrap"><div id="gtools"><input type="search" id="gq" placeholder="Search notes…" autocomplete="off"></div><div id="ghits"></div><div class="empty" id="gempty" style="display:none;position:absolute;inset:0">The vault is empty.<br>orc writes notes as work happens.</div><canvas id="gc"></canvas></div><div id="note"><div class="empty">Click a node to read the note.</div></div></div>
<div class="page" id="p-stats"></div><div class="page" id="p-limits"></div>
<div class="split" id="p-diffs"><div class="l" id="df-list"></div><div class="r" id="df-detail"></div></div>
</main>
<script>${CLIENT}</script></body></html>`;
