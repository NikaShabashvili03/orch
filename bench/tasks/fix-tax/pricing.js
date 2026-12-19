import { TAX_RATE } from './config.js';
export function withTax(net) { return net * (1 + TAX_RATE); }
