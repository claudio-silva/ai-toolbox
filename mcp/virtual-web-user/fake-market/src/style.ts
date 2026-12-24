import { className } from './presentation.ts';

const CSS = `
*{box-sizing:border-box}
body{margin:0;font:16px/1.45 system-ui,sans-serif;background:#f4f5f7;color:#1d1f24}
a{color:#0b6e69}
img{max-width:100%}
.topbar{background:#fff;border-bottom:1px solid #dfe2e7}
.topbar-inner{max-width:1040px;margin:0 auto;padding:12px 20px;display:flex;gap:20px;align-items:center;flex-wrap:wrap}
.brand{font-weight:800;font-size:22px;text-decoration:none;color:#0b6e69;margin-right:auto}
.navlink{text-decoration:none;color:#1d1f24;font-weight:500}
.page{max-width:1040px;margin:0 auto;padding:24px 20px 80px}
.hero{background:#0b6e69;color:#fff;border-radius:14px;padding:28px}
.searchform{display:flex;gap:8px;flex-wrap:wrap}
.input{width:100%;padding:10px 12px;border:1px solid #c3c8d0;border-radius:8px;font:inherit;background:#fff;color:#1d1f24;text-align:left}
.searchform .input{width:auto;flex:1;min-width:200px}
.button{display:inline-block;padding:10px 18px;border:1px solid #0b6e69;border-radius:8px;background:#0b6e69;color:#fff;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
.secondary{background:#fff;color:#0b6e69}
.danger{background:#fff;color:#a61b2b;border-color:#a61b2b}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px;margin-top:16px}
.card{background:#fff;border:1px solid #dfe2e7;border-radius:12px;padding:12px}
.card h3{font-size:15px;margin:8px 0 2px}
.cardphoto{width:100%;aspect-ratio:1;object-fit:cover;border-radius:8px}
.price{font-weight:800;font-size:18px;margin:4px 0}
.muted{color:#626975;font-size:14px}
.row{display:flex;gap:16px;align-items:center;background:#fff;border:1px solid #dfe2e7;border-radius:12px;padding:12px;margin-bottom:12px;flex-wrap:wrap}
.thumb{width:88px;height:88px;object-fit:cover;border-radius:8px}
.grow{flex:1;min-width:200px}
.badge{display:inline-block;padding:2px 8px;border-radius:99px;background:#e3f1ef;font-size:13px}
.panel{background:#fff;border:1px solid #dfe2e7;border-radius:12px;padding:24px;max-width:680px}
.field{margin-bottom:18px}
.label{display:block;font-weight:600;margin-bottom:6px}
.checks{display:flex;gap:18px;flex-wrap:wrap}
.listbox{list-style:none;margin:4px 0 0;padding:4px;border:1px solid #c3c8d0;border-radius:8px;background:#fff;max-height:240px;overflow:auto}
.option{padding:8px 10px;border-radius:6px;cursor:pointer}
.option:hover,.option[data-active]{background:#e3f1ef}
.thumbs{display:flex;gap:10px;flex-wrap:wrap;margin:10px 0 0;padding:0;list-style:none}
.thumbitem{display:flex;flex-direction:column;gap:4px;align-items:center;font-size:13px}
.thumbitem[data-over]{outline:2px dashed #0b6e69;outline-offset:3px;border-radius:8px}
.handle{border:0;background:none;font-size:20px;padding:4px 16px;cursor:grab;color:#626975}
.menubox{position:relative;display:inline-block}
.menu{position:absolute;top:100%;left:0;z-index:4;list-style:none;margin:0;padding:4px;min-width:200px;background:#fff;border:1px solid #c3c8d0;border-radius:8px;box-shadow:0 6px 20px #0003}
.error{color:#a61b2b;font-size:14px;margin:6px 0 0}
.actions{position:relative;display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.gallery{display:flex;margin-bottom:12px;gap:12px;flex-wrap:wrap}
.gallery img{width:280px;aspect-ratio:1;object-fit:cover;border-radius:10px}
.description{white-space:pre-wrap}
.bubble{background:#fff;border:1px solid #dfe2e7;border-radius:12px;padding:10px 14px;max-width:520px}
.mine{background:#e3f1ef;margin-left:auto}
.feedlist{max-width:620px}
.feedlist article{margin-bottom:14px}
.cookies{position:fixed;left:0;right:0;bottom:0;min-height:38vh;background:#202329;color:#fff;padding:32px;z-index:20;box-shadow:0 -8px 30px #0006}
.cookies .actions{margin-top:16px}
.cover{position:absolute;inset:-8px;z-index:5;background:#fff4cfee;border:1px solid #d9b650;border-radius:10px;display:flex;align-items:center;justify-content:space-between;padding:0 14px}
.shortcuts{margin-top:24px;padding:14px;border:1px dashed #c3c8d0;border-radius:10px}
.challenge{max-width:420px;margin:12vh auto;background:#fff;border:1px solid #dfe2e7;border-radius:12px;padding:28px;text-align:center}
.dialog{border:0;border-radius:12px;padding:24px;box-shadow:0 12px 50px #0005}
.playground{height:220px;overflow:auto;border:1px solid #c3c8d0;border-radius:8px;padding:12px}
.passthrough{display:contents}
[hidden]{display:none!important}
`;

export function stylesheet(variant: number | null): string {
  return CSS.replace(/\.([a-z][a-z-]*)/g, (_, name: string) => `.${className(variant, name)}`);
}
