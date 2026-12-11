// 冒烟测试：用极简假 DOM 跑 main.js 的加载 + init（演示模式），
// 目的是抓 TDZ / 未定义引用 / 初始化顺序这类会让面板"永久转圈"的错误。
const fs = require("fs");
const vm = require("vm");

function styleObj() {
  return new Proxy({}, {
    get(t, k) { if (k === "setProperty" || k === "removeProperty") return () => {}; return t[k] !== undefined ? t[k] : ""; },
    set(t, k, v) { t[k] = v; return true; }
  });
}
function cl() {
  const s = new Set();
  return {
    add(...a) { a.forEach((x) => s.add(x)); },
    remove(...a) { a.forEach((x) => s.delete(x)); },
    toggle(c, f) { if (f === undefined) { s.has(c) ? s.delete(c) : s.add(c); } else if (f) s.add(c); else s.delete(c); return s.has(c); },
    contains(c) { return s.has(c); }
  };
}
function el(tag) {
  const e = {
    tagName: String(tag || "div").toUpperCase(), style: styleObj(), dataset: {}, classList: cl(),
    children: [], childNodes: [], hidden: false, textContent: "", innerHTML: "", value: "",
    className: "", title: "", disabled: false, draggable: false, checked: false,
    offsetWidth: 0, offsetHeight: 0, clientWidth: 300, clientHeight: 600,
    scrollTop: 0, scrollHeight: 0, scrollLeft: 0,
    addEventListener() {}, removeEventListener() {},
    appendChild(c) { this.children.push(c); this.childNodes.push(c); return c; },
    insertBefore(c) { this.children.push(c); return c; },
    replaceChild(c) { return c; }, removeChild() {}, remove() {},
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {}, hasAttribute() { return false; },
    querySelector() { return el("div"); }, querySelectorAll() { return []; },
    getElementsByTagName() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, right: 300, bottom: 600, width: 300, height: 600 }; },
    closest() { return null; }, focus() {}, blur() {}, click() {}, select() {}, scrollIntoView() {},
    dispatchEvent() {}, cloneNode() { return el("div"); }, animate() { return { onfinish: null, cancel() {} }; },
    getContext() { return { drawImage() {}, clearRect() {}, fillRect() {} }; },
    toDataURL() { return "data:image/png;base64,iVBORw0KGgo="; },
    toBlob(cb) { cb && cb(null); },
    getContext2D() {},
    matches() { return false; }
  };
  return e;
}

const store = new Map();
global.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); }
};
const docEl = el("html");
global.document = {
  documentElement: docEl, body: el("body"), head: el("head"),
  activeElement: null, hasFocus: () => true, visibilityState: "visible",
  getElementById() { return el("div"); },
  querySelector() { return el("div"); },
  querySelectorAll() { return []; },
  createElement(t) { return el(t); },
  createDocumentFragment() { return el("fragment"); },
  createTextNode(t) { return { textContent: t }; },
  addEventListener() {}, removeEventListener() {},
  execCommand() { return true; }
};
global.window = {
  addEventListener() {}, removeEventListener() {},
  innerWidth: 340, innerHeight: 700,
  __adobe_cep__: null,
  setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: (f) => setTimeout(f, 0),
  navigator: { platform: "Win32", userAgent: "CEP" },
  location: { reload() {}, href: "" },
  getComputedStyle() { return { getPropertyValue() { return ""; } }; }
};
global.navigator = global.window.navigator;
global.location = global.window.location;
global.requestAnimationFrame = global.window.requestAnimationFrame;
global.getComputedStyle = global.window.getComputedStyle;
global.cep = null;
global.alert = () => {};

const target = process.argv[2] || require("path").join(__dirname, "..", "main.js");
const code = fs.readFileSync(target, "utf8");
const errors = [];
process.on("uncaughtException", (e) => { errors.push(e); });
try {
  vm.runInThisContext(code, { filename: "main.js" });
} catch (e) {
  console.log("加载期抛错：", e && e.stack);
  process.exit(1);
}
setTimeout(() => {
  if (errors.length) {
    console.log("运行期未捕获错误：");
    errors.forEach((e) => console.log("  -", e && e.message));
    process.exit(1);
  }
  console.log("冒烟测试通过：main.js 加载 + init 未抛错"); process.exit(0);
}, 500);




