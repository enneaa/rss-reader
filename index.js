const siyuan = require("siyuan");
const {Plugin, showMessage, fetchSyncPost, Setting, Dialog, Menu} = siyuan;

const DATA_FILE = "rss.json";
const FILE_META = "feeds.json";
const FILE_UI = "ui.json";
const FILE_DOC_INDEX = "docindex.json";
// ===== 拆分存储（meta v4）=====
// 旧版把「设置 + 文件夹 + 视图 + 全部订阅源元数据」塞进一个 feeds.json（40KB+），位于同步目录。
// 思源同步按文件粒度做 last-writer-wins：一端改动即整表覆盖另一端，多端之间会互相
// 「丢订阅源 / 丢文件夹」（目录文件被旧版 meta 覆盖后，源清单直接消失）。
// 拆分后每个订阅源一个独立文件 feed_<feedId>.json，冲突粒度降到单个源；
// feeds.json 只保留目录级信息（settings/folders/views/deletedUrls）与已知 id 清单。
const feedMetaFile = (feedId) => "feed_" + feedId + ".json";
const FEED_META_PREFIX = "feed_";
const FEED_META_SUFFIX = ".json";
const META_VERSION_SPLIT = 4;
// 启动加载的并发上限：避免一次打出数百个 IPC 造成尖峰（限流后仍然很快，但更平稳）
const FEED_LOAD_LIMIT = 4;
const SHARD_READ_LIMIT = 4;
// 源元数据文件都很小，启动时可以比文章分片更激进地并发读取
const META_LOAD_LIMIT = 8;
// 落盘并发上限：一次保存可能涉及上百个分片，全部并发写会给内核造成尖峰
const WRITE_CONCURRENCY = 4;

// 文章分片：每 100 条一个文件，items_<feedId>_c0001.json（c0001 是最新一组），
// items_<feedId>.json 是旧版单文件，items_<feedId>_<yyyyMM>.json 是旧版月分片，仅用于迁移
const SHARD_SIZE = 100;
// 正文只保留最近 2 组（最多 200 条）的缓存，更早的直接删除
const CONTENT_KEEP_SHARDS = 2;
const shardKey = (index) => "c" + String(index + 1).padStart(4, "0");
const isChunkShard = (key) => /^c\d{4,}$/.test(String(key || ""));
const itemsFile = (feedId, key) => key ? "items_" + feedId + "_" + key + ".json" : "items_" + feedId + ".json";
const monthKey = (ts) => {
    const d = new Date(Number(ts) || Date.now());
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, "0");
};
const contentsFile = (feedId) => "contents_" + feedId + ".json";
// 正文分片与文章分片同键：contents_<feedId>_c0001.json；contents_<feedId>.json 是旧版整源单文件，仅用于迁移
const contentsShardFile = (feedId, key) => "contents_" + feedId + "_" + key + ".json";
const LATER_ID = "readlater";
const QIAOMU_ID = "qiaomu";
const BUILTIN_FEEDS = [
    {name: "阮一峰的网络日志", feed: "http://feeds.feedburner.com/ruanyifeng"},
    {name: "云风的 BLOG", feed: "http://blog.codingnow.com/atom.xml"},
    {name: "张鑫旭-鑫空间-鑫生活", feed: "http://www.zhangxinxu.com/wordpress/?feed=rss2"},
    {name: "Tw93 潮流周刊", feed: "https://weekly.tw93.fun/rss.xml"},
    {name: "Reorx's Forge", feed: "https://reorx.com/feed.xml"},
    {name: "Pseudoyu", feed: "https://www.pseudoyu.com/zh/index.xml"},
];
const DEFAULT_TEMPLATE = "> {{ feed }}\n> {{ date }}\n> {{ link }}\n\n{{ content }}";
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MAX_CONTENT = 80000;
// 写盘失败（常见于思源同步时文件被短暂占用）的重试间隔，总等待约 8 秒
const WRITE_RETRY_DELAYS = [300, 800, 2000, 5000];
const DROP_TAGS = new Set(["SCRIPT", "STYLE", "IFRAME", "NOSCRIPT", "FORM", "INPUT", "BUTTON",
    "TEXTAREA", "SELECT", "SVG", "CANVAS", "VIDEO", "AUDIO", "LINK", "META", "OBJECT", "EMBED"]);

const DEFAULT_DATA = () => ({
    version: 1,
    folders: [],
    feeds: [],
    // 视图：所有文章 / 收藏 / 稍后读 是内置视图，自定义筛选是同构的普通视图
    views: [],
    // 删除墓碑：多端同步时防止旧 meta 把已删订阅源带回来
    deletedUrls: {},
    clearedAt: 0,
    settings: {
        notebook: "",
        rootTitle: "RSS",
        // 父文档 ID：设置里填的是文档 ID 时记录，保存文章时优先按它解析真实路径
        rootDocId: "",
        openAfterSave: true,
        autoRefresh: true,
        // 自动拉取间隔（分钟）：启动检查、后台巡检、面板打开都按它节流
        refreshMinutes: 1440,
        // 预览页点击左右区域翻页
        tapPage: false,
        // 预览页键盘翻页：焦点在侧栏面板内时 ↑↓ 上下翻页、←→ 上一篇/下一篇
        previewKeys: true,
        embedVideo: true,
        // 预览翻译引擎：microsoft（默认）或 siyuan
        translateEngine: "microsoft",
        didaToken: "",
        didaProjectIds: "",
        didaAutoImport: true,
        didaMarkDone: true,
        template: DEFAULT_TEMPLATE,
    },
    ui: {
        view: "tree",
        activeKind: "view",
        activeId: "all",
        query: "",
        searchOpen: false,
        expanded: {},
        readFilter: "all",
        // 主页面（订阅源树）的排序方式：name / unread / recent
        treeSort: "name",
        // 主页面只看有未读的订阅源（内置视图与文件夹列表不受影响）
        treeUnreadOnly: false,
        // 上次成功拉取的时间（本机），用于跨重启的间隔节流
        lastRefreshAt: 0,
        // 文章列表的呈现视图按「kind|id」各自记忆：compact / summary / expanded
        viewModeBySource: {},
    },
});

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// 文档 ID 形如 20261127110404-7u6gxt2，用于校验内核返回值。
const isDocId = (value) => typeof value === "string" && /^\d{14}-[0-9a-z]{7}$/.test(value);

const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
    (c) => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));

// 多选态下分组标题需要与图标同宽：用一个不可见的 graphic 占位
const GRAPHIC_CELL = '<span class="b3-list-item__graphic" style="visibility:hidden"><svg><use xlink:href="#iconFile"></use></svg></span>';

const plain = (s) => String(s == null ? "" : s)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

// 微软翻译返回的内容可能带 HTML 实体，翻译插入前解码一次。
function decodeEntities(s) {
    const d = document.createElement("div");
    d.innerHTML = String(s == null ? "" : s);
    return d.textContent || "";
}

function hashStr(s) {
    const str = String(s == null ? "" : s);
    let h = 5381;
    for (let i = 0; i < str.length; i++) {
        h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    }
    return (h >>> 0).toString(36);
}

function fmtDate(ts) {
    if (!ts) {
        return "";
    }
    const d = new Date(ts);
    if (isNaN(d.getTime())) {
        return "";
    }
    const p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
        " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function resolveUrl(u, base) {
    if (!u) {
        return "";
    }
    try {
        return new URL(u, base).href;
    } catch (e) {
        return u;
    }
}

function parseDate(s) {
    if (!s) {
        return 0;
    }
    const t = Date.parse(s);
    return isNaN(t) ? 0 : t;
}

function safeName(s) {
    let out = String(s == null ? "" : s)
        .replace(/[\u0000-\u001f]/g, " ")
        .replace(/[\\/:*?"<>|#^]/g, "-")
        .replace(/\s+/g, " ")
        .trim();
    if (out.length > 120) {
        out = out.slice(0, 120).trim();
    }
    return out || "untitled";
}

// 按块/段落边界截断 HTML，避免切断标签。
function truncateHtml(html, max) {
    const src = String(html || "");
    if (src.length <= max) {
        return src;
    }
    const slice = src.slice(0, max);
    const cuts = [slice.lastIndexOf("</p>"), slice.lastIndexOf("</div>"), slice.lastIndexOf("</li>"), slice.lastIndexOf("\n")];
    let best = -1;
    for (let i = 0; i < cuts.length; i++) {
        if (cuts[i] > best) {
            best = cuts[i];
        }
    }
    if (best > max * 0.5) {
        return slice.slice(0, best + 4);
    }
    return slice;
}

// 媒体字段在不同数据源里可能是字符串、对象或数组，统一归一化为 http(s) 地址。
function normalizeMediaUrl(value) {
    if (!value) {
        return "";
    }
    if (typeof value === "string") {
        const url = value.trim();
        return /^https?:\/\//i.test(url) ? url : "";
    }
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            const found = normalizeMediaUrl(value[i]);
            if (found) {
                return found;
            }
        }
        return "";
    }
    if (typeof value === "object") {
        const keys = ["url", "src", "href", "file", "audio", "link", "playUrl", "mediaUrl", "enclosure"];
        for (let i = 0; i < keys.length; i++) {
            const found = normalizeMediaUrl(value[keys[i]]);
            if (found) {
                return found;
            }
        }
        if (value.media) {
            return normalizeMediaUrl(value.media);
        }
    }
    return "";
}

let luteInstance = null;

function getLute() {
    if (luteInstance !== null) {
        return luteInstance;
    }
    try {
        if (window.Lute && typeof window.Lute.New === "function") {
            luteInstance = window.Lute.New();
        } else {
            luteInstance = false;
        }
    } catch (e) {
        luteInstance = false;
    }
    return luteInstance;
}

function html2md(html) {
    if (!html) {
        return "";
    }
    const lute = getLute();
    if (lute) {
        try {
            if (typeof lute.HTML2Md === "function") {
                const md = lute.HTML2Md(html);
                if (md && md.trim()) {
                    return md;
                }
            }
            if (typeof lute.HTML2BlockDOM === "function" && typeof lute.BlockDOM2Md === "function") {
                const md = lute.BlockDOM2Md(lute.HTML2BlockDOM(html));
                if (md && md.trim()) {
                    return md;
                }
            }
        } catch (e) {
            // fall through to the built-in converter
        }
    }
    return fallbackHtml2Md(html);
}

function nodeMd(node) {
    if (node.nodeType === 3) {
        return node.nodeValue.replace(/\s+/g, " ");
    }
    if (node.nodeType !== 1) {
        return "";
    }
    const tag = node.tagName.toUpperCase();
    if (DROP_TAGS.has(tag)) {
        return "";
    }
    const inner = () => {
        let s = "";
        node.childNodes.forEach((c) => {
            s += nodeMd(c);
        });
        return s;
    };
    if (tag === "BR") {
        return "  \n";
    }
    if (tag === "HR") {
        return "\n\n---\n\n";
    }
    if (/^H[1-6]$/.test(tag)) {
        return "\n\n" + "#".repeat(Number(tag[1])) + " " + inner().trim() + "\n\n";
    }
    if (["P", "DIV", "SECTION", "ARTICLE", "HEADER", "FOOTER", "MAIN", "ASIDE", "FIGURE", "FIGCAPTION", "ADDRESS"].indexOf(tag) >= 0) {
        return "\n\n" + inner().trim() + "\n\n";
    }
    if (tag === "BLOCKQUOTE") {
        return "\n\n" + inner().trim().split("\n").map((l) => "> " + l).join("\n") + "\n\n";
    }
    if (tag === "PRE") {
        return "\n\n```\n" + node.textContent.replace(/\n+$/, "") + "\n```\n\n";
    }
    if (tag === "CODE") {
        const inPre = node.parentNode && node.parentNode.tagName && node.parentNode.tagName.toUpperCase() === "PRE";
        return inPre ? node.textContent : "`" + node.textContent + "`";
    }
    if (tag === "STRONG" || tag === "B") {
        const t = inner().trim();
        return t ? "**" + t + "**" : "";
    }
    if (tag === "EM" || tag === "I") {
        const t = inner().trim();
        return t ? "*" + t + "*" : "";
    }
    if (tag === "DEL" || tag === "S") {
        const t = inner().trim();
        return t ? "~~" + t + "~~" : "";
    }
    if (tag === "A") {
        const href = node.getAttribute("href") || "";
        const t = inner().trim() || href;
        if (!href || /^javascript:/i.test(href)) {
            return t;
        }
        return "[" + t.replace(/[[\]]/g, "") + "](" + href + ")";
    }
    if (tag === "IMG") {
        const src = node.getAttribute("src") || node.getAttribute("data-src") || "";
        if (!src) {
            return "";
        }
        return "\n\n![" + (node.getAttribute("alt") || "").replace(/[[\]]/g, "") + "](" + src + ")\n\n";
    }
    if (tag === "UL" || tag === "OL") {
        let s = "\n\n";
        let i = 0;
        node.childNodes.forEach((li) => {
            if (li.nodeType !== 1 || li.tagName.toUpperCase() !== "LI") {
                return;
            }
            i++;
            const body = nodeMd(li).trim().replace(/\n{2,}/g, "\n").replace(/\n/g, "\n  ");
            s += (tag === "OL" ? i + ". " : "- ") + body + "\n";
        });
        return s + "\n";
    }
    if (tag === "TABLE") {
        const rows = [];
        node.querySelectorAll("tr").forEach((tr) => {
            const cells = [];
            tr.querySelectorAll("th,td").forEach((td) => {
                cells.push(plain(td.textContent));
            });
            if (cells.length) {
                rows.push(cells);
            }
        });
        if (!rows.length) {
            return "";
        }
        return "\n\n" + rows.map((r) => r.join(" | ")).join("\n") + "\n\n";
    }
    return inner();
}

function fallbackHtml2Md(html) {
    try {
        const doc = new DOMParser().parseFromString('<div id="rss-root">' + String(html) + "</div>", "text/html");
        const root = doc.getElementById("rss-root");
        if (!root) {
            return plain(html);
        }
        return nodeMd(root).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    } catch (e) {
        return plain(html);
    }
}

function directChild(el, name) {
    for (let i = 0; i < el.childNodes.length; i++) {
        const c = el.childNodes[i];
        if (c.nodeType === 1 && c.nodeName === name) {
            return c;
        }
    }
    return null;
}

function directText(el, names) {
    for (let i = 0; i < names.length; i++) {
        const c = directChild(el, names[i]);
        if (c && (c.textContent || "").trim()) {
            return (c.textContent || "").trim();
        }
    }
    return "";
}

function parseFeedXml(xmlText, feedUrl) {
    let doc;
    try {
        doc = new DOMParser().parseFromString(xmlText, "text/xml");
    } catch (e) {
        throw new Error("xml");
    }
    if (!doc || doc.getElementsByTagName("parsererror").length > 0) {
        throw new Error("xml");
    }
    const root = doc.documentElement;
    if (!root) {
        throw new Error("xml");
    }
    const atomEntries = doc.getElementsByTagName("entry");
    const isAtom = atomEntries.length > 0;
    const channel = directChild(root, "channel") || (root.nodeName === "feed" ? root : null);
    const title = isAtom
        ? directText(channel || root, ["title"])
        : (channel ? directText(channel, ["title"]) : directText(root, ["title"]));
    const siteUrl = isAtom
        ? ""
        : (channel ? directText(channel, ["link"]) : "");

    const nodes = isAtom ? Array.from(atomEntries) : Array.from(doc.getElementsByTagName("item"));
    if (!nodes.length && !title) {
        throw new Error("format");
    }
    const items = [];
    nodes.forEach((node) => {
        const atom = node.nodeName === "entry";
        let link = "";
        if (atom) {
            const links = Array.from(node.getElementsByTagName("link"));
            let fallback = "";
            links.forEach((l) => {
                const rel = l.getAttribute("rel");
                const href = l.getAttribute("href") || "";
                if (!href) {
                    return;
                }
                if (!fallback) {
                    fallback = href;
                }
                if ((!rel || rel === "alternate") && !link) {
                    link = href;
                }
            });
            link = link || fallback;
        } else {
            link = directText(node, ["link"]);
            if (!link) {
                const g = directChild(node, "guid");
                if (g && g.getAttribute("isPermaLink") !== "false") {
                    link = (g.textContent || "").trim();
                }
            }
        }

        const guidRaw = atom ? directText(node, ["id"]) : directText(node, ["guid"]);
        const itemTitle = directText(node, ["title"]);
        const dateRaw = atom
            ? directText(node, ["published", "updated"])
            : directText(node, ["pubDate", "dc:date", "date"]);
        const contentEl = atom ? directChild(node, "content") : directChild(node, "content:encoded");
        const contentHtml = contentEl ? (contentEl.textContent || "") : "";
        const summaryHtml = atom ? directText(node, ["summary"]) : directText(node, ["description"]);
        const body = (contentHtml && contentHtml.trim()) || summaryHtml || "";

        let audio = "";
        let audioType = "";
        let video = "";
        let videoType = "";
        const considerMedia = (url, type) => {
            if (!url) {
                return;
            }
            const mediaType = String(type || "");
            if (/^video\//i.test(mediaType)) {
                if (!video) {
                    video = url;
                    videoType = mediaType;
                }
            } else if (/^audio\//i.test(mediaType) || /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)(\?|$)/i.test(url)) {
                if (!audio) {
                    audio = url;
                    audioType = mediaType || "audio";
                }
            } else if (!mediaType && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url) && !video) {
                video = url;
                videoType = "video";
            }
        };
        if (atom) {
            Array.from(node.getElementsByTagName("link")).forEach((l) => {
                if ((l.getAttribute("rel") || "") === "enclosure") {
                    considerMedia(l.getAttribute("href"), l.getAttribute("type"));
                }
            });
        } else {
            const enclosure = directChild(node, "enclosure");
            if (enclosure) {
                considerMedia(enclosure.getAttribute("url"), enclosure.getAttribute("type"));
            }
            Array.from(node.getElementsByTagName("media:content")).forEach((m) => {
                considerMedia(m.getAttribute("url"), m.getAttribute("type"));
            });
        }

        items.push({
            guid: guidRaw || link || ("h:" + hashStr(itemTitle + "|" + dateRaw + "|" + link)),
            title: plain(itemTitle).slice(0, 300) || "(untitled)",
            link: resolveUrl(link, feedUrl),
            date: parseDate(dateRaw),
            summary: plain(summaryHtml).slice(0, 300),
            content: truncateHtml(String(body || ""), MAX_CONTENT),
            audio: audio ? resolveUrl(audio, feedUrl) : "",
            audioType: audioType,
            video: video ? resolveUrl(video, feedUrl) : "",
            videoType: videoType,
        });
    });
    let icon = "";
    if (isAtom) {
        icon = directText(channel || root, ["icon", "logo"]);
    } else if (channel) {
        const imageEl = directChild(channel, "image");
        if (imageEl) {
            icon = directText(imageEl, ["url"]);
        }
    }
    if (!icon) {
        icon = directText(root, ["icon", "logo"]);
    }
    const homePage = resolveUrl(siteUrl || "", feedUrl);
    if (!icon && homePage) {
        try {
            icon = new URL("/favicon.ico", homePage).href;
        } catch (e) {
            icon = "";
        }
    }
    return {
        title: plain(title) || "",
        siteUrl: resolveUrl(siteUrl, feedUrl),
        icon: resolveUrl(icon, feedUrl),
        items: items.slice(0, 300),
    };
}

const FETCH_TIMEOUT = 8000;
const FETCH_CONCURRENCY = 5;
// 同一域名最多允许 2 条车道：既避免把站点打爆，也不让源特别多的域名排成一条长队。
const HOST_CONCURRENCY = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 工具栏的未读筛选图标：外圈 + 内点（思源图标集里没有现成的）
const UNREAD_ICON = '<svg viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.4"></circle><circle cx="8" cy="8" r="2.6" fill="currentColor"></circle></svg>';
// 「显示全部」状态：只有外圈；「只看未读」状态：外圈 + 内点
const RING_ICON = '<svg viewBox="0 0 16 16" width="14" height="14"><circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.4"></circle></svg>';

// 思源内置图标名（离线兜底）：正常情况直接读图标主题注入的 symbol，用不到这份名单
const VIEW_ICONS = [
    "iconGallery", "iconBoard", "iconTerminal", "iconCamera", "iconLinkOff", "iconSoftWrap",
    "iconImgDown", "iconArrowDown", "iconOpen", "iconKey", "iconClock", "iconAttr",
    "iconPaste", "iconEmail", "iconPhone", "iconDrag", "iconNumber", "iconCalendar",
    "iconIndeterminateCheck", "iconPlugin", "iconUsers", "iconZoomIn", "iconZoomOut", "iconFeedback",
    "iconCloseRound", "iconLayout", "iconFullscreenExit", "iconFullscreen", "iconScrollHoriz", "iconScrollVert",
    "iconSparkles", "iconDatabase", "iconKeyboardHide", "iconBIU", "iconCloud", "iconCloudSucc",
    "iconCloudOff", "iconCloudError", "iconWorkspace", "iconLiandi", "iconRiffCard", "iconEyeoff",
    "iconEye", "iconReplace", "iconLtr", "iconRtl", "iconBack", "iconForward",
    "iconLayoutBottom", "iconLayoutRight", "iconRef", "iconDark", "iconLight", "iconMode",
    "iconHistory", "iconFilter", "iconClear", "iconTransform", "iconFormat", "iconQuit",
    "iconHideDock", "iconDock", "iconInbox", "iconGithub", "iconGitHubI", "iconHTML5",
    "iconStar", "iconSpreadEven", "iconSpreadOdd", "iconScrollWrapped", "iconSelectText", "iconHand",
    "iconSiYuan", "iconAdd", "iconMoon", "iconCut", "iconUncheck", "iconListItem",
    "iconDot", "iconSub", "iconSup", "iconUnderline", "iconPDF", "iconVideo",
    "iconA", "iconN", "iconM", "iconYuque", "iconRightTop", "iconLeftTop",
    "iconLeftBottom", "iconRightBottom", "iconTopRight", "iconTopLeft", "iconBottomLeft", "iconBottomRight",
    "iconBazaar", "iconMove", "iconKeymap", "iconFont", "iconUnpin", "iconPin",
    "iconVIP", "iconSelect", "iconSuper", "iconSQL", "iconMark", "iconEdit",
    "iconSplitTB", "iconSplitLR", "iconSort", "iconFocus", "iconDownload", "iconExact",
    "iconRegex", "iconGit", "iconLeft", "iconMenu", "iconMoreV", "iconTags",
    "iconRefresh", "iconLock", "iconUnlock", "iconAccount", "iconEmbed", "iconImage",
    "iconMarkdown", "iconLanguage", "iconBookmark", "iconH1", "iconH2", "iconH3",
    "iconH4", "iconH5", "iconH6", "iconMath", "iconClose", "iconRestore",
    "iconFiles", "iconFilesRoot", "iconMax", "iconMin", "iconSettings", "iconFolder",
    "iconSearch", "iconFile", "iconRight", "iconHeart", "iconGlobalGraph", "iconGraph",
    "iconParagraph", "iconHeadings", "iconInsertLeft", "iconInsertRight", "iconBefore", "iconAfter",
    "iconDeleteColumn", "iconDeleteRow", "iconInsertColumn", "iconInsertRow", "iconCode", "iconTable",
    "iconOpenWindow", "iconQuote", "iconStrike", "iconLine", "iconBoth", "iconCopy",
    "iconTrashcan", "iconMore", "iconUpload", "iconBug", "iconContract", "iconInlineCode",
    "iconDown", "iconCheck", "iconTheme", "iconInfo", "iconExpand", "iconPreview",
    "iconRecord", "iconPause", "iconPlay", "iconEmoji", "iconLink", "iconRedo",
    "iconUndo", "iconAlignCenter", "iconAlignLeft", "iconAlignRight", "iconBold", "iconIndent",
    "iconOutdent", "iconItalic", "iconList", "iconOrderedList", "iconMp", "iconZhihu",
    "iconHelp", "iconUp",
];

// 可选的图标：直接读当前图标主题注入的全部 svg symbol，不同主题的图标集都能覆盖到
function allViewIcons() {
    const names = [];
    const seen = new Set();
    try {
        Array.prototype.forEach.call(document.querySelectorAll("symbol[id]"), (el) => {
            const id = el.getAttribute("id") || "";
            if (id.indexOf("icon") === 0 && id.length > 4 && !seen.has(id)) {
                seen.add(id);
                names.push(id);
            }
        });
    } catch (e) {
        // 取不到就退回内置名单
    }
    return names.length ? names : VIEW_ICONS.slice();
}

// 旧版自定义筛选 -> 视图（规则字段原样搬进 rule，id 保持不变）
const viewFromFilter = (f) => ({
    id: f.id,
    name: f.name || "",
    icon: "",
    system: false,
    rule: {
        type: "custom",
        keyword: f.keyword || "",
        exclude: f.exclude || "",
        feedId: f.feedId || "",
        read: f.read || "all",
        star: f.star || "all",
        days: Math.max(0, parseInt(f.days, 10) || 0),
    },
});

async function runPool(items, limit, worker) {
    const results = new Array(items.length);
    let cursor = 0;
    const size = Math.max(1, Math.min(limit, items.length));
    const runners = [];
    for (let i = 0; i < size; i++) {
        runners.push((async () => {
            while (true) {
                const index = cursor++;
                if (index >= items.length) {
                    return;
                }
                results[index] = await worker(items[index], index);
            }
        })());
    }
    await Promise.all(runners);
    return results;
}

async function withRetry(fn, attempts, shouldStop) {
    let lastError = null;
    for (let i = 0; i < attempts; i++) {
        if (typeof shouldStop === "function" && shouldStop()) {
            break;
        }
        try {
            return await fn();
        } catch (e) {
            lastError = e;
            const retryable = e && (e.kind === "network" || e.kind === "retry");
            if (!retryable || i === attempts - 1) {
                break;
            }
            await sleep(1000 * Math.pow(2, i));
        }
    }
    throw lastError;
}

function headerValue(headers, name) {
    if (!headers) {
        return "";
    }
    const lower = name.toLowerCase();
    const keys = Object.keys(headers);
    for (let i = 0; i < keys.length; i++) {
        if (keys[i].toLowerCase() === lower) {
            const value = headers[keys[i]];
            if (Array.isArray(value)) {
                return value[0] || "";
            }
            return value || "";
        }
    }
    return "";
}

async function apiPost(url, data) {
    // 优先异步接口，避免同步 XHR 阻塞界面；不可用时回退。
    if (typeof siyuan.fetchPost === "function") {
        try {
            if (siyuan.fetchPost.length >= 3) {
                return await new Promise((resolve) => {
                    siyuan.fetchPost(url, data, (resp) => resolve(resp));
                });
            }
            const resp = await siyuan.fetchPost(url, data);
            if (resp !== undefined) {
                return resp;
            }
        } catch (e) {
            // 回退到同步接口
        }
    }
    return fetchSyncPost(url, data);
}

// 限并发 map：避免一次打出上百个 IPC/HTTP 请求（惊群）造成内存与 IO 尖峰。
// 结果顺序与入参一致。
async function mapLimit(items, limit, fn) {
    const list = Array.isArray(items) ? items : [];
    const n = list.length;
    const out = new Array(n);
    const width = Math.max(1, Math.min(Number(limit) || 8, n || 1));
    let cursor = 0;
    const worker = async () => {
        for (;;) {
            const i = cursor++;
            if (i >= n) {
                return;
            }
            out[i] = await fn(list[i], i);
        }
    };
    const workers = [];
    for (let k = 0; k < width; k++) {
        workers.push(worker());
    }
    await Promise.all(workers);
    return out;
}

async function proxyFetch(url, extraHeaders) {
    const headers = [
        {"User-Agent": USER_AGENT},
        {"Accept": "application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8"},
    ].concat(extraHeaders || []);
    const resp = await apiPost("/api/network/forwardProxy", {
        url: url,
        method: "GET",
        timeout: FETCH_TIMEOUT,
        contentType: "text/plain",
        headers: headers,
        payload: "",
        payloadEncoding: "text",
        responseEncoding: "text",
    });
    if (!resp || resp.code !== 0) {
        const err = new Error((resp && resp.msg) || "network");
        err.kind = "network";
        throw err;
    }
    const data = resp.data || {};
    return {
        status: data.status || 0,
        body: String(data.body || ""),
        headers: data.headers || null,
    };
}

class RssReader extends Plugin {
    async onload() {
        this.disposed = false;
        this.dockEl = null;
        this.dock = null;
        // 面板是否在可视区：后台预加载据此决定要不要重绘列表
        this.dockVisible = true;
        this.rendered = false;
        this.refreshing = false;
        this.refreshRunId = 0;
        // 正在请求中的源：中止后立刻重新刷新时，避免对同一个源重复发请求
        this.fetchingFeedIds = new Set();
        this.savingIds = new Set();
        this.notebooks = [];
        this.dialogEl = null;
        this.store = DEFAULT_DATA();
        this.dirtyItems = new Set();
        this.dirtyContents = new Set();
        // 拆分存储（meta v4）：哪些源的元数据文件需要重写，以及上次落盘时存在的源 id。
        // 后者用于发现「已删除的源」并清理其 feed_<id>.json 文件。
        this.dirtyFeeds = new Set();
        this.knownFeedIds = new Set();
        this.writeQueues = new Map();
        this.docIndex = {};
        this.dirtyDocIndex = false;
        this.contents = {};
        // 正文按月份分片：只把真正需要读写的月份载入内存（见 ensureContentMonths）
        this.contentsMonths = new Map();   // feedId -> Set(month)
        this.contentMonthOf = new Map();   // feedId -> Map(guid -> month)
        this.dirtyContentMonths = new Set(); // "feedId@month"
        this.contentTouch = new Map();     // feedId -> 最近访问时间（LRU 卸载用）
        this.contentsPinned = new Set();   // 预览中的源，不参与内存卸载
        this.readFilter = "all";
        this.readabilityCtor = undefined;
        this.cleaning = false;
        this.linkSaving = false;
        this.didaImporting = false;
        this.selectMode = false;
        this.selected = new Set();
        this.feedSelectMode = false;
        this.selectedFeeds = new Set();
        this.plainCache = new Map();
        this.sanitizeCache = new Map();
        this.pathCache = new Map();
        this.suppressClickUntil = 0;
        this.catalog = null;
        // 微信公众号订阅源单独放，发现页单列一组
        this.wechatCatalog = null;
        // AnyFeeder 整理的可访问源，发现页单列一组
        this.anyfeederCatalog = null;
        this.discoverQuery = "";
        this.articleIndex = new Map();
        this.articleIndexDirty = true;
        // 滚动位置只在本次运行内记忆：按视图键分开存，避免树/列表互相串位
        this.scrollMem = new Map();
        // 预览页各篇文章各自的滚动位置（按文章 id 记，避免切文章时串位）
        this.previewScrollMem = new Map();
        // 当前渲染出来的预览文章 id：切走时用它把滚动位置存回对应文章
        this.previewRenderedId = "";
        this.lastScrollKey = "";
        // 预览翻译状态（不落盘）
        this.translating = false;
        this.translateRunId = 0;
        this.translateControllers = [];
        this.transCache = new Map();
        // 文章分片懒加载：启动只读源元数据，正文分片后台补齐
        this.backgroundLoadTimer = null;
        this.backgroundLoading = null;
        // 列表结果缓存（仅无搜索词时使用）
        this.filterCache = null;
        // 直接暴露 store：原 Proxy 只做永不命中的键判断，没有实际作用。
        this.data = this.store;
        await this.loadAll();
        this.docIndex = (await this.loadData(FILE_DOC_INDEX).catch(() => null)) || {};
        this.articleIndexDirty = true;
        // 已读筛选需要读回持久化值，必须在 loadAll 之后初始化。
        this.readFilter = (this.data.ui && this.data.ui.readFilter) || "all";
        this.visibleCount = (this.data.ui && this.data.ui.visibleCount) || 40;
        this.ensureLaterFeed();
        this.ensureViews();
        this.setupSetting();
        // 启动后自动拉取一次滴答链接；失败静默，不打断使用。
        this.autoImportDida().catch(() => undefined);
        // 后台巡检：只排一个「到点才醒」的定时器，不再每分钟空转
        this.scheduleNextRefresh();
        // 启动后延后 120 秒做一次检查：给思源启动同步/索引重建让路（内核启动后
        // 前一两分钟是启动同步与索引高峰，此时刷新写盘最容易撞出同步失败）；
        // 只有距上次拉取超过间隔才会真的发请求，频繁重启不会反复拉取。
        this.startupTimer = setTimeout(() => {
            this.startupTimer = null;
            this.autoRefresh();
        }, 120000);
    }

    onLayoutReady() {
        if (this.disposed || this.dock) {
            return;
        }
        this.setupLinkMenu();
        this.dock = this.addDock({
            config: {
                position: "LeftBottom",
                size: {width: 240, height: 0},
                icon: "iconSpreadOdd",
                title: this.i18n.dockTitle,
                hotkey: "",
            },
            data: {},
            type: "rssReaderDock",
            init: (dock) => {
                if (this.disposed) {
                    return;
                }
                this.dockEl = dock.element;
                this.dockEl.classList.add("fn__flex-column", "fn__flex-1", "rss-dock");
                this.dockEl.style.height = "100%";
                // 面板自身可获焦：方向键快捷键只在焦点位于侧栏面板内时生效
                this.dockEl.setAttribute("tabindex", "-1");
                this.clickBound = false;
                // dock 可能被销毁后重建，滚动监听要允许重新绑定
                this.scrollBound = false;
                // 键盘翻页：监听挂在 dock 元素上，焦点不在面板内时事件根本到不了这里
                if (!this.dockEl.hasAttribute("data-rss-keys")) {
                    this.dockEl.setAttribute("data-rss-keys", "1");
                    this.dockEl.addEventListener("keydown", (e) => this.onPreviewKey(e));
                }
                this.rendered = true;
                this.safeRender();
                this.setupDockObserver();
                this.setupSizeObserver();
                this.autoRefresh();
            },
            destroy: () => {
                this.dockEl = null;
            },
        });
    }

    onunload() {
        // 卸载时禁止落盘：同步 checkout 写回本插件数据文件会触发内核 dataChanges
        // → 前端 reload 本插件，若卸载时再写盘会再次触发 dataChanges，形成
        // 「reload→写盘→reload」连锁（实测连续 5 次），把前端卡到同步等待编辑器
        // 落盘超时（15 秒）→ 同步失败回滚 → 下轮重来，死循环。
        // 脏数据在这里丢弃：轮末集中落盘后脏窗口只有几秒，代价远小于同步死锁；
        // this.disposed = true 会让 save()/saveNow() 直接返回。
        this.disposed = true;
        this.closeDialog();
        this.closeMenu();
        if (this.linkMenuHandler) {
            this.eventBus.off("open-menu-link", this.linkMenuHandler);
            this.linkMenuHandler = null;
        }
        if (this.searchTimer) {
            clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
        }
        if (this.startupTimer) {
            clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.saveRetryTimer) {
            clearTimeout(this.saveRetryTimer);
            this.saveRetryTimer = null;
        }
        if (this.dockObserver) {
            try {
                this.dockObserver.disconnect();
            } catch (e) {
                // ignore
            }
            this.dockObserver = null;
        }
        if (this.sizeObserver) {
            try {
                this.sizeObserver.disconnect();
            } catch (e) {
                // ignore
            }
            this.sizeObserver = null;
        }
        if (this.dockEl) {
            try {
                this.dockEl.innerHTML = "";
            } catch (e) {
                // ignore
            }
        }
        this.dockEl = null;
        this.rendered = false;
    }

    // ===== 拆分存储（meta v4）：每个订阅源一个文件 =====
    // petal 目录路径（内核 /api/file/* 需要 data/ 前缀的相对路径）
    petalDirPath() {
        return "data/storage/petal/" + (this.name || "rss-reader");
    }

    // 列出 petal 目录下所有文件名。失败（旧内核无 readDir、权限异常等）返回 null。
    async listPetalFileNames() {
        try {
            const resp = await apiPost("/api/file/readDir", {path: this.petalDirPath()});
            if (!resp || resp.code !== 0 || !Array.isArray(resp.data)) {
                return null;
            }
            return resp.data.map((ent) => String((ent && ent.name) || "")).filter(Boolean);
        } catch (e) {
            return null;
        }
    }

    // 从文件名清单中筛出 feed_<id>.json 的 id。
    feedMetaIdsFrom(names) {
        const ids = [];
        (names || []).forEach((name) => {
            if (name.length > FEED_META_PREFIX.length + FEED_META_SUFFIX.length &&
                name.indexOf(FEED_META_PREFIX) === 0 &&
                name.lastIndexOf(FEED_META_SUFFIX) === name.length - FEED_META_SUFFIX.length) {
                const id = name.slice(FEED_META_PREFIX.length, name.length - FEED_META_SUFFIX.length);
                if (id) {
                    ids.push(id);
                }
            }
        });
        return ids;
    }

    // 列出目录下所有 feed_<id>.json，返回 id 数组。失败返回 null。
    async listFeedMetaIds() {
        const names = await this.listPetalFileNames();
        if (!names) {
            return null;
        }
        return this.feedMetaIdsFrom(names);
    }

    // 从 items_*/contents_* 文件名里解析所属订阅源 id。解析不出返回 ""。
    feedIdFromDataFile(name) {
        let rest = "";
        if (name.indexOf("items_") === 0) {
            rest = name.slice("items_".length);
        } else if (name.indexOf("contents_") === 0) {
            rest = name.slice("contents_".length);
        } else {
            return "";
        }
        if (rest.length <= FEED_META_SUFFIX.length) {
            return "";
        }
        rest = rest.slice(0, rest.length - FEED_META_SUFFIX.length); // 去掉 .json
        const m = /^(.*)_(c\d{4,}|\d{6})$/.exec(rest);
        return m ? m[1] : rest;
    }

    // 清理孤儿数据文件：items_*/contents_* 所属的源已不存在（不属于任何已知源）。
    // 只删「文件名能解析出 id 且 id 不在 validIds 里」的，保守不误伤。
    cleanupOrphanFiles(names, validIds) {
        if (!names || !names.length || !validIds) {
            return 0;
        }
        let removed = 0;
        names.forEach((name) => {
            if (name.indexOf("items_") !== 0 && name.indexOf("contents_") !== 0) {
                return;
            }
            const id = this.feedIdFromDataFile(name);
            if (id && !validIds.has(id)) {
                this.queueRemove(name);
                removed++;
            }
        });
        return removed;
    }

    /**
     * 清理「已被按条数分片取代、但当初没删掉」的旧数据文件。
     *
     * 什么时候会有这种文件：旧版整源单文件（items_<id>.json / contents_<id>.json）
     * 和旧月分片（*_<id>_yyyyMM.json）在迁移时由 queueRemove 排队删除，
     * 但删除请求撞上思源同步占用文件时会静默失败（见 queueRemove 的 catch），
     * 于是文件就永远留在同步目录里白白占体积、还被同步一直带着。
     *
     * 判定必须保守：只有「元数据里该源的分片已经全是按条数分片（c0001…）
     * 且对应分片确实在磁盘上」时才删——这代表内容早已迁进新分片，旧文件是纯冗余。
     * 否则宁可不删，那说明迁移还没完成，旧文件仍是唯一数据源。
     */
    cleanupSupersededFiles(names) {
        if (!names || !names.length) {
            return 0;
        }
        const present = new Set(names);
        const chunkOnDisk = {items: new Set(), contents: new Set()};
        names.forEach((name) => {
            const m = /^(items|contents)_([A-Za-z0-9]+)_c\d{4,}\.json$/.exec(name);
            if (m) {
                chunkOnDisk[m[1]].add(m[2]);
            }
        });
        let removed = 0;
        // 旧月分片：<前缀><id>_<yyyyMM>.json（6 位纯数字，不会和 c0001 混淆）
        const dropMonthShards = (prefix, id) => {
            const head = prefix + id + "_";
            names.forEach((name) => {
                if (name.indexOf(head) !== 0 || !/^\d{6}\.json$/.test(name.slice(head.length))) {
                    return;
                }
                this.queueRemove(name);
                removed++;
            });
        };
        this.store.feeds.forEach((feed) => {
            if (!feed || !feed.id) {
                return;
            }
            const shards = Array.isArray(feed.shards) ? feed.shards : [];
            if (shards.length && shards.every(isChunkShard) && chunkOnDisk.items.has(feed.id)) {
                const legacy = itemsFile(feed.id);
                if (present.has(legacy)) {
                    this.queueRemove(legacy);
                    removed++;
                }
                dropMonthShards("items_", feed.id);
            }
            const contentShards = Array.isArray(feed.contentShards) ? feed.contentShards : [];
            if (contentShards.length && contentShards.every(isChunkShard) && chunkOnDisk.contents.has(feed.id)) {
                const legacy = contentsFile(feed.id);
                if (present.has(legacy)) {
                    this.queueRemove(legacy);
                    removed++;
                }
                dropMonthShards("contents_", feed.id);
            }
        });
        return removed;
    }

    async loadAll() {
        // feeds.json 读失败绝不能当「没有配置」：内核启动瞬间启动同步可能正在
        // checkout 这个文件，读到半截/被锁。误判成新装会把默认 settings 写回去，
        // 父文档/笔记本/文件夹配置就丢了。重试 3 次；仍失败则开启目录写入保护。
        let meta = null;
        let metaError = false;
        for (let i = 0; i < 3; i++) {
            try {
                meta = await this.loadData(FILE_META);
                metaError = false;
            } catch (e) {
                // 抛错 = 文件存在但读取/解析失败；resolve(null) = 文件真不存在（全新安装）
                metaError = true;
                meta = null;
            }
            if (meta && typeof meta === "object") {
                break;
            }
            if (i < 2 && metaError) {
                await sleep(2000);
            }
        }
        const metaVersion = meta ? (Number(meta.version) || 0) : 0;
        // 新旧目录都接受：旧版（v3 及以下）带完整 feeds 数组；新版（v4+）只有 settings/folders/views。
        const hasDirConfig = !!(meta && (Array.isArray(meta.feeds) || metaVersion >= META_VERSION_SPLIT));
        if (metaError && !hasDirConfig) {
            // 重试后仍读不出有效目录：本次会话禁止写目录文件（metaWriteBlocked 挡住
            // saveNow 对 feeds.json 的写入），等下次启动再读，绝不拿默认值覆盖磁盘
            this.metaWriteBlocked = true;
            console.error("[rss-reader] feeds.json 加载失败，已开启目录写入保护；本会话内配置不会被覆盖");
        }
        if (hasDirConfig) {
            this.store.settings = Object.assign(DEFAULT_DATA().settings, meta.settings || {});
            // 清理已移除功能的残留配置，避免旧数据重新激活乔木订阅或旧版清理策略。
            delete this.store.settings.qiaomuEnabled;
            delete this.store.settings.qiaomuOrigin;
            delete this.store.settings.autoClean;
            this.store.folders = Array.isArray(meta.folders) ? meta.folders : [];
            this.store.views = Array.isArray(meta.views) ? meta.views : [];
            // 旧版 filters 迁移成同构视图；id 不变，已保存的选中态无需重映射
            if (!this.store.views.length && Array.isArray(meta.filters)) {
                this.store.views = meta.filters.map(viewFromFilter);
            }
            this.store.deletedUrls = (meta.deletedUrls && typeof meta.deletedUrls === "object") ? meta.deletedUrls : {};
            this.store.clearedAt = Number(meta.clearedAt) || 0;
            // ===== 订阅源元数据来源合并 =====
            // 拆分文件 feed_<id>.json 优先（每源一个，冲突粒度细）；旧版目录里的 feeds 数组兜底。
            // 同一 id 两边都有时，以拆分文件为准（它是“更新的一份”）；旧版独有 / 拆分独有都保留。
            const metaById = new Map();
            if (Array.isArray(meta.feeds)) {
                meta.feeds.forEach((f) => { if (f && f.id) { metaById.set(f.id, f); } });
            }
            const petalNames = await this.listPetalFileNames();
            const perFeedIds = petalNames ? this.feedMetaIdsFrom(petalNames) : null;
            const legacyHasFeeds = Array.isArray(meta.feeds) && meta.feeds.length > 0;
            // 枚举失败（旧内核无 readDir、权限异常）且没有旧版内联清单：
            // 视为加载异常，开启写入保护——否则会把空清单当真相，把拆分文件全删掉。
            this.metaWriteBlocked = (perFeedIds === null) && !legacyHasFeeds;
            if (perFeedIds && perFeedIds.length) {
                const loaded = await mapLimit(perFeedIds, META_LOAD_LIMIT, async (id) => {
                    const one = await this.loadData(feedMetaFile(id)).catch(() => null);
                    if (one && typeof one === "object") {
                        if (!one.id) {
                            one.id = id;
                        }
                        return one;
                    }
                    // 文件存在但内容坏了：至少保留 id，免得整个源被静默丢掉
                    return {id: id};
                });
                loaded.forEach((f) => { if (f && f.id) { metaById.set(f.id, f); } });
            }
            const rawFeeds = Array.from(metaById.values());
            // 需要迁移的情形：目录仍是旧版（v3 及以下）；或旧版目录里明明有源，
            // 但一个拆分文件都没生成（首次升级）。纯 v4 且无源时不重复迁移，免每次启动空跑。
            this.migrateMetaPending = !this.metaWriteBlocked && ((metaVersion < META_VERSION_SPLIT) ||
                (legacyHasFeeds && (!perFeedIds || perFeedIds.length === 0)));
            // 启动只建源骨架：文章分片在后台按源懒加载，避免 100+ 源、近千个分片阻塞启动。
            const feeds = rawFeeds.map((info) => {
                const feed = Object.assign({}, info, {articles: [], _loaded: false});
                feed.shards = Array.isArray(info.shards) ? info.shards.slice() : [];
                feed.contentShards = Array.isArray(info.contentShards) ? info.contentShards.slice() : [];
                if (!Array.isArray(feed.sources)) {
                    feed.sources = [];
                }
                return feed;
            });
            // 墓碑命中：这些源已被删过，旧 meta 同步回来也不再恢复，顺手清文件
            const dead = feeds.filter((f) => f.url && this.feedTombstoned(f.url));
            dead.forEach((f) => {
                (Array.isArray(f.shards) ? f.shards : []).forEach((m) => this.queueRemove(itemsFile(f.id, m)));
                this.queueRemove(itemsFile(f.id));
                this.removeContentsFiles(f);
                // 拆分文件也要清掉，否则旧设备同步回来的 feed_<id>.json 会把它复活
                this.queueRemove(feedMetaFile(f.id));
            });
            const alive = feeds.filter((f) => !(f.url && this.feedTombstoned(f.url)));
            // 移除已废弃的乔木精选订阅源与其缓存文件。
            const stale = alive.filter((f) => f.id === QIAOMU_ID || f.isQiaomu);
            if (stale.length) {
                const staleIds = stale.map((f) => f.id);
                this.store.feeds = alive.filter((f) => staleIds.indexOf(f.id) < 0);
                stale.forEach((f) => {
                    this.queueRemove(itemsFile(f.id));
                    this.removeContentsFiles(f);
                });
            } else {
                this.store.feeds = alive;
            }
            // 稍后读条目少且可能被立即写入，启动时直接加载，避免懒加载写回时覆盖旧数据
            const laterFeed = this.store.feeds.find((f) => f.id === LATER_ID);
            if (laterFeed) {
                await this.loadFeedArticles(laterFeed);
            }
            // 上次存在、这次已消失的源：顺手清掉残留的文章与正文文件，否则永远不会被回收
            const knownIds = Array.isArray(meta.knownIds) ? meta.knownIds : [];
            const liveIds = new Set(this.store.feeds.map((f) => f.id));
            knownIds.forEach((id) => {
                if (id && !liveIds.has(id)) {
                    this.queueRemove(itemsFile(id));
                    this.queueRemove(contentsFile(id));
                    // 源已不属于任何一个有效目录：同步目录里可能还残留它的拆分文件
                    if (!perFeedIds || perFeedIds.indexOf(id) < 0) {
                        this.queueRemove(feedMetaFile(id));
                    }
                }
            });
            // 记录本次落盘时的源 id，供后续发现「已删除的源」并清理 feed_<id>.json
            this.knownFeedIds = new Set(this.store.feeds.map((f) => f.id));
            // 预置每个源元数据指纹：未变的不重写，避免每次启动都把上百个文件全刷一遍。
            this.feedMetaSig = new Map();
            this.store.feeds.forEach((f) => {
                this.feedMetaSig.set(f.id, hashStr(JSON.stringify(this.metaFeed(f))));
            });
            // 迁移：旧版目录或尚无拆分文件 → 清掉指纹，saveNow 会写成 feed_<id>.json。
            if (this.migrateMetaPending) {
                this.store.feeds.forEach((f) => this.feedMetaSig.delete(f.id));
                this.migrateMetaPending = false;
                // 迁移后主动落盘一次：生成 feed_<id>.json、把目录瘦身为 v4。
                // 否则要等到用户下一次操作（收藏/刷新）才会真正迁移。
                this.save();
            }
            // 孤儿数据文件清理：items_*/contents_* 所属的源已不在任何清单里时就删除。
            // validIds 取并集（当前源 + 目录 knownIds + 磁盘上的拆分文件 id），保守不误删。
            if (!this.metaWriteBlocked && petalNames) {
                const validIds = new Set();
                this.store.feeds.forEach((f) => validIds.add(f.id));
                (Array.isArray(meta.knownIds) ? meta.knownIds : []).forEach((id) => { if (id) { validIds.add(id); } });
                (perFeedIds || []).forEach((id) => { if (id) { validIds.add(id); } });
                this.cleanupOrphanFiles(petalNames, validIds);
                // 迁移完成后旧文件偶有删除失败（同步占用），这里补删；判定见方法注释
                this.cleanupSupersededFiles(petalNames);
            }
            // 界面状态（当前选中/展开/搜索词）只属于本机：放 localStorage，
            // 不写进思源同步目录，避免多端来回覆盖产生无意义的同步流量与冲突。
            const localUi = this.readUiLocal();
            const legacyUi = localUi ? null : await this.loadData(FILE_UI).catch(() => null);
            const ui = localUi || legacyUi;
            if (ui && typeof ui === "object") {
                this.store.ui = Object.assign(DEFAULT_DATA().ui, ui);
                delete this.store.ui.lastCleanupAt;
            }
            if (!localUi) {
                this.saveUiLocal();
            }
            if (legacyUi) {
                // 旧版本把界面状态写进了同步目录，迁移后删掉，避免旧值再次回流
                this.queueRemove(FILE_UI);
            }
            // 首屏渲染后再在后台补齐其余源的文章，避免阻塞打开面板
            this.scheduleArticlePreload();
            return;
        }
        const legacy = await this.loadData(DATA_FILE).catch(() => null);
        if (!legacy || typeof legacy !== "object") {
            return;
        }
        this.store.settings = Object.assign(DEFAULT_DATA().settings, legacy.settings || {});
        delete this.store.settings.autoClean;
        this.store.ui = Object.assign(DEFAULT_DATA().ui, legacy.ui || {});
        delete this.store.ui.lastCleanupAt;
        this.store.folders = Array.isArray(legacy.folders) ? legacy.folders : [];
        this.store.views = Array.isArray(legacy.views) ? legacy.views
            : Array.isArray(legacy.filters) ? legacy.filters.map(viewFromFilter) : [];
        const feeds = Array.isArray(legacy.feeds) ? legacy.feeds : [];
        feeds.forEach((feed) => {
            if (!Array.isArray(feed.articles)) {
                feed.articles = [];
            }
            feed._loaded = true;
            this.dedupe(feed);
            this.dirtyItems.add(feed.id);
        });
        this.store.feeds = feeds;
        await this.saveNow();
        // 新格式已经落盘，旧单文件不再需要；不删的话它会被同步一直带着
        this.queueRemove(DATA_FILE);
    }

    // 懒加载单个源的文章分片；同一源并发调用会复用同一个 Promise。
    async loadFeedArticles(feed) {
        if (!feed) {
            return feed;
        }
        if (feed._loaded) {
            return feed;
        }
        if (feed._loading) {
            return feed._loading;
        }
        feed._loading = (async () => {
            const months = Array.isArray(feed.shards) ? feed.shards.slice() : [];
            // 并发读取月分片，用限并发避免一次打满 IPC。
            const shardData = await mapLimit(months, SHARD_READ_LIMIT,
                (m) => this.loadData(itemsFile(feed.id, m)).catch(() => null));
            // 旧版单文件只在「没有分片」或「上次确认存在旧数据」时才探测。
            const legacy = (!months.length || feed.legacyItems === true)
                ? await this.loadData(itemsFile(feed.id)).catch(() => null)
                : null;
            const collected = [];
            shardData.forEach((data, i) => {
                const key = months[i];
                if (data && Array.isArray(data.articles)) {
                    // 新式按条数分片：记住文章所在分片，正文分片与文章分片同键
                    if (isChunkShard(key)) {
                        data.articles.forEach((a) => {
                            if (a) {
                                a._shardKey = key;
                            }
                        });
                    }
                    collected.push(...data.articles);
                }
            });
            if (legacy && Array.isArray(legacy.articles) && legacy.articles.length) {
                collected.push(...legacy.articles);
                feed.legacyItems = true;
            }
            feed.articles = collected;
            feed.shards = months;
            if (!Array.isArray(feed.contentShards)) {
                feed.contentShards = [];
            }
            if (!Array.isArray(feed.sources)) {
                feed.sources = [];
            }
            this.dedupe(feed);
            feed._loaded = true;
            // 旧月分片 / 旧整源文件：标记脏，下一轮落盘时自动迁移成按 100 条分片
            const needShardMigration = feed.legacyItems === true || months.some((k) => !isChunkShard(k));
            const needContentMigration = feed.legacyContents === true ||
                feed.contentShards.some((k) => !isChunkShard(k));
            if (needShardMigration || needContentMigration) {
                this.dirtyItems.add(feed.id);
                this.save();
            }
            return feed;
        })().finally(() => {
            feed._loading = null;
        });
        return feed._loading;
    }

    async ensureFeedLoaded(feed) {
        if (!feed || feed._loaded) {
            return;
        }
        await this.loadFeedArticles(feed);
        this.articleIndexDirty = true;
        this.aggCache = null;
        this.filterCache = null;
    }

    async ensureFeedsLoaded(feeds) {
        const list = (Array.isArray(feeds) ? feeds : []).filter((f) => f && !f._loaded);
        if (!list.length) {
            return;
        }
        await mapLimit(list, FEED_LOAD_LIMIT, (f) => this.loadFeedArticles(f).catch(() => undefined));
        this.articleIndexDirty = true;
        this.aggCache = null;
        this.filterCache = null;
    }

    // 当前列表视图会用到哪些源：源本身 / 文件夹内的源 / 全部视图。
    scopeFeedsForCurrentView() {
        const ui = (this.data && this.data.ui) || {};
        if (ui.view !== "list") {
            return [];
        }
        if (ui.activeKind === "feed") {
            const feed = this.feedById(ui.activeId);
            return feed ? [feed] : [];
        }
        if (ui.activeKind === "folder") {
            const id = ui.activeId;
            return (this.data.feeds || []).filter((f) => (f.folderId || "") === id);
        }
        return this.data.feeds || [];
    }

    // 后台加载完某个源后，它是否会影响当前列表的内容
    feedAffectsCurrentList(feed) {
        const ui = (this.data && this.data.ui) || {};
        if (ui.activeKind === "feed") {
            return !!feed && feed.id === ui.activeId;
        }
        if (ui.activeKind === "folder") {
            return !!feed && (feed.folderId || "") === ui.activeId;
        }
        return true;
    }

    async ensureViewArticlesLoaded() {
        const feeds = this.scopeFeedsForCurrentView().filter((f) => f && !f._loaded);
        if (!feeds.length) {
            return false;
        }
        await this.ensureFeedsLoaded(feeds);
        return true;
    }

    // 启动首屏后，分片在后台补齐；当前列表每隔一段时间渐进刷新一次。
    scheduleArticlePreload() {
        if (this.backgroundLoadTimer || this.disposed) {
            return;
        }
        this.backgroundLoadTimer = setTimeout(() => {
            this.backgroundLoadTimer = null;
            this.preloadAllFeedArticles().catch(() => undefined);
        }, 600);
    }

    preloadAllFeedArticles() {
        if (this.backgroundLoading) {
            return this.backgroundLoading;
        }
        this.backgroundLoading = (async () => {
            const feeds = (this.store.feeds || []).filter((f) => f && !f._loaded);
            let lastPaint = 0;
            await mapLimit(feeds, FEED_LOAD_LIMIT, async (feed) => {
                if (this.disposed) {
                    return;
                }
                await this.loadFeedArticles(feed).catch(() => undefined);
                this.articleIndexDirty = true;
                this.aggCache = null;
                this.filterCache = null;
                const now = Date.now();
                // 只在面板可见、不在预览、且该源确实影响当前列表时才重绘
                if (this.rendered && !this.preview && this.dockVisible !== false &&
                    this.data.ui.view === "list" && this.feedAffectsCurrentList(feed) &&
                    now - lastPaint > 700) {
                    lastPaint = now;
                    try {
                        this.renderBody();
                    } catch (e) {
                        // ignore
                    }
                }
            });
            if (this.disposed) {
                return;
            }
            this.articleIndexDirty = true;
            this.aggCache = null;
            this.filterCache = null;
            if (this.rendered && !this.preview) {
                try {
                    if (this.data.ui.view === "list") {
                        this.renderBody();
                    } else {
                        this.render();
                    }
                } catch (e) {
                    // ignore
                }
            }
        })().finally(() => {
            this.backgroundLoading = null;
        });
        return this.backgroundLoading;
    }

    dedupe(feed) {
        const seen = new Map();
        const out = [];
        (feed.articles || []).forEach((a) => {
            const keys = [a.guid, a.link, "h:" + hashStr((a.title || "") + "|" + (a.date || ""))];
            let dup = null;
            keys.forEach((k) => {
                if (k && seen.has(k)) {
                    dup = seen.get(k);
                }
            });
            if (dup) {
                dup.starred = dup.starred || !!a.starred;
                dup.docId = dup.docId || a.docId || "";
                // 合并时不能把已读状态退回去：任一条已读即视为已读。
                dup.read = dup.read || !!a.read;
                keys.forEach((k) => {
                    if (k) {
                        seen.set(k, dup);
                    }
                });
                return;
            }
            keys.forEach((k) => {
                if (k) {
                    seen.set(k, a);
                }
            });
            out.push(a);
        });
        feed.articles = out;
    }

    metaFeed(feed) {
        return {
            id: feed.id,
            url: feed.url,
            title: feed.title,
            folderId: feed.folderId || "",
            lastFetched: feed.lastFetched || 0,
            error: feed.error || "",
            // 连续失败次数与下次允许自动重试的时间：避免每次刷新都死磕坏源
            failCount: feed.failCount || 0,
            nextRetryAt: feed.nextRetryAt || 0,
            etag: feed.etag || "",
            lastModified: feed.lastModified || "",
            isLater: !!feed.isLater,
            siteUrl: feed.siteUrl || "",
            iconUrl: feed.iconUrl || "",
            shards: Array.isArray(feed.shards) ? feed.shards : [],
            legacyItems: !!feed.legacyItems,
            // 正文分片清单与迁移标记：迁移没写完时下次启动还能接着搬
            contentShards: Array.isArray(feed.contentShards) ? feed.contentShards : [],
            legacyContents: !!feed.legacyContents,
            autoFullText: !!feed.autoFullText,
        };
    }

    save() {
        // 普通状态变更走防抖，避免连续点击反复全量写盘。
        if (this.disposed) {
            return Promise.resolve();
        }
        // 刷新轮内抑制零散写盘：每源合并后只置脏，轮末统一落盘。
        // 写盘窗口从整轮几十秒收敛到几秒，降低与内核/LAN 同步窗口重叠
        // 触发「检测到工作空间文件被修改」同步中止的概率。
        if (this.batchSave) {
            return Promise.resolve();
        }
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
        }
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.saveNow().catch(() => undefined);
        }, 1000);
        return Promise.resolve();
    }

    // 全局写盘闸门：不同文件的写入也限制并发，避免批量操作一次打出上百个 IPC
    async withWriteSlot(fn) {
        if (this.disposed) {
            return undefined;
        }
        if (!this.writeSlots) {
            this.writeSlots = {active: 0, queue: []};
        }
        const slots = this.writeSlots;
        if (slots.active < WRITE_CONCURRENCY) {
            slots.active++;
        } else {
            await new Promise((resolve) => slots.queue.push(resolve));
        }
        try {
            return await fn();
        } finally {
            const next = slots.queue.shift();
            if (next) {
                next();
            } else {
                slots.active--;
            }
        }
    }

    // 同一个文件的写入串行排队：防抖后仍可能有多次 saveNow 交叠，
    // 并发写会让旧快照后落盘，把新值覆盖掉。
    queueWrite(file, data) {
        if (!this.writeQueues) {
            this.writeQueues = new Map();
        }
        // 有新数据要写，之前暂存的旧快照作废
        if (this.stashWrites) {
            this.stashWrites.delete(file);
        }
        const prev = this.writeQueues.get(file) || Promise.resolve();
        const next = prev.catch(() => undefined).then(() =>
            this.withWriteSlot(() => Promise.resolve(this.saveData(file, data)).then(() => true)));
        const tracked = next.catch(async (e) => {
            console.error("[rss-reader] write " + file, e);
            // 同步期间文件可能被短暂占用：多试几次（约 8 秒），不要立刻报错
            for (let i = 0; i < WRITE_RETRY_DELAYS.length; i++) {
                if (this.disposed) {
                    return false;
                }
                await sleep(WRITE_RETRY_DELAYS[i]);
                try {
                    await this.withWriteSlot(() => this.saveData(file, data));
                    return true;
                } catch (e2) {
                    console.error("[rss-reader] write retry " + (i + 1) + " failed " + file, e2);
                }
            }
            // 仍失败：把快照暂存，等下轮保存再补写，避免这次改动丢失
            if (!this.stashWrites) {
                this.stashWrites = new Map();
            }
            this.stashWrites.set(file, data);
            this.scheduleSaveRetry();
            this.notifyWriteFailed(file);
            return false;
        });
        this.writeQueues.set(file, tracked);
        tracked.then(() => {
            if (this.writeQueues.get(file) === tracked) {
                this.writeQueues.delete(file);
            }
        });
        return tracked;
    }

    // 写失败提示按文件节流，避免同步期间连续弹窗
    notifyWriteFailed(file) {
        if (!this.writeFailAt) {
            this.writeFailAt = new Map();
        }
        const last = this.writeFailAt.get(file) || 0;
        if (Date.now() - last < 60000) {
            return;
        }
        this.writeFailAt.set(file, Date.now());
        showMessage(this.i18n.writeFailed.replace("{file}", file));
    }

    // 暂存失败的数据，15 秒后再尝试落盘
    scheduleSaveRetry() {
        if (this.saveRetryTimer || this.disposed) {
            return;
        }
        this.saveRetryTimer = setTimeout(() => {
            this.saveRetryTimer = null;
            if (!this.disposed && this.stashWrites && this.stashWrites.size) {
                this.saveNow().catch(() => undefined);
            }
        }, 15000);
    }

    // 界面状态的本机键：加插件名，避免同一浏览器里多个工作空间互相覆盖
    uiLocalKey() {
        return "rss-reader-ui:" + (this.name || "rss-reader");
    }

    readUiLocal() {
        try {
            const raw = window.localStorage.getItem(this.uiLocalKey());
            const parsed = raw ? JSON.parse(raw) : null;
            return parsed && typeof parsed === "object" ? parsed : null;
        } catch (e) {
            return null;
        }
    }

    saveUiLocal() {
        try {
            window.localStorage.setItem(this.uiLocalKey(), JSON.stringify(this.store.ui || {}));
        } catch (e) {
            // 隐私模式/配额不足：界面状态丢了不影响使用
        }
    }

    // 删除也排进同一个队列，避免「刚删掉又被一笔未完成的写入重建」
    queueRemove(file) {
        if (!this.writeQueues) {
            this.writeQueues = new Map();
        }
        const prev = this.writeQueues.get(file) || Promise.resolve();
        const next = prev.catch(() => undefined).then(() => this.withWriteSlot(() => this.removeData(file)));
        const tracked = next.catch(() => undefined);
        this.writeQueues.set(file, tracked);
        tracked.then(() => {
            if (this.writeQueues.get(file) === tracked) {
                this.writeQueues.delete(file);
            }
        });
        return tracked;
    }

    saveNow() {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (this.disposed) {
            return Promise.resolve();
        }
        const jobs = [];
        // 上次因同步占用没写成功的快照先补写；同一文件的更新数据随后入队会覆盖它
        if (this.stashWrites && this.stashWrites.size) {
            this.stashWrites.forEach((data, file) => {
                jobs.push(this.queueWrite(file, data));
            });
            this.stashWrites.clear();
        }
        // 界面状态写本机 localStorage，不占用同步目录（见 loadAll 里的说明）
        this.store.ui.visibleCount = this.visibleCount || 40;
        this.saveUiLocal();
        if (this.dirtyDocIndex) {
            jobs.push(this.queueWrite(FILE_DOC_INDEX, this.docIndex || {}));
            this.dirtyDocIndex = false;
        }
        const pendingItems = this.dirtyItems;
        // 先摘走再写盘：写盘期间的新改动进入新集合，不会被误清空。
        this.dirtyItems = new Set();
        this.dirtyContents = new Set();
        for (const id of pendingItems) {
            const feed = this.feedById(id);
            if (!feed) {
                continue;
            }
            // 兜底：文章分片还没加载时绝不能用空列表回写，否则会把历史分片清空
            if (feed._loaded === false) {
                this.dirtyItems.add(id);
                continue;
            }
            const articles = (feed.articles || []).map((a) => ({
                id: a.id,
                guid: a.guid,
                title: a.title,
                link: a.link,
                date: a.date,
                lastSeen: a.lastSeen || 0,
                summary: a.summary,
                read: a.read,
                starred: a.starred,
                docId: a.docId,
                hasContent: !!a.hasContent,
                // 正文被清理回收过：刷新时不再用 RSS 内嵌内容回填，等用户再次打开再抓
                bodyPruned: !!a.bodyPruned,
                author: a.author || "",
                site: a.site || "",
                excerpt: a.excerpt || "",
                image: a.image || "",
                sourceId: a.sourceId || "",
                audio: a.audio || "",
                audioType: a.audioType || "",
                video: a.video || "",
                videoType: a.videoType || "",
            }));
            // 按发布时间倒序，每 100 条一个分片（c0001 为最新），标一条已读只重写所在分片。
            // 条目与正文使用同一保留策略：只留最近 2 组（最多 200 条），更早的条目和正文一起删除
            const sorted = articles.slice().sort((a, b) => (Number(b.date) || 0) - (Number(a.date) || 0));
            const keepCount = CONTENT_KEEP_SHARDS * SHARD_SIZE;
            let kept = sorted;
            if (sorted.length > keepCount) {
                kept = sorted.slice(0, keepCount);
                const keepGuids = new Set(kept.map((a) => a && a.guid).filter(Boolean));
                feed.articles = (feed.articles || []).filter((a) => !a || !a.guid || keepGuids.has(a.guid));
            }
            const chunks = [];
            for (let i = 0; i < kept.length; i += SHARD_SIZE) {
                chunks.push(kept.slice(i, i + SHARD_SIZE));
            }
            const shards = chunks.map((_, i) => shardKey(i));
            const chunkOf = new Map();
            kept.forEach((a, i) => {
                if (a && a.guid) {
                    chunkOf.set(a.guid, shards[Math.floor(i / SHARD_SIZE)]);
                }
            });
            const keepShards = new Set(shards.slice(0, CONTENT_KEEP_SHARDS));
            const keepGuids = new Set(kept.map((a) => a && a.guid).filter(Boolean));
            const articleByGuid = new Map();
            (feed.articles || []).forEach((a) => {
                if (a && a.guid) {
                    articleByGuid.set(a.guid, a);
                }
            });
            const articleCopyByGuid = new Map();
            kept.forEach((a) => {
                if (a && a.guid) {
                    articleCopyByGuid.set(a.guid, a);
                }
            });
            // 正文分片与文章分片同键，只保留最近 2 组（最多 200 条）；
            // 旧月分片/旧整源文件不做迁移，直接删除
            const prevContentShards = Array.isArray(feed.contentShards) ? feed.contentShards.slice() : [];
            const monthOf = this.contentMonthOf.get(id);
            const store = this.contents[id];
            if (!this.contentShardSig) {
                this.contentShardSig = new Map();
            }
            if (monthOf && store) {
                Array.from(monthOf.keys()).forEach((guid) => {
                    const oldKey = monthOf.get(guid);
                    const newKey = chunkOf.get(guid);
                    if (!isChunkShard(oldKey) || !newKey || !keepShards.has(newKey) || !keepGuids.has(guid)) {
                        delete store[guid];
                        monthOf.delete(guid);
                        this.dirtyContentMonths.add(id + "@" + oldKey);
                        const article = articleByGuid.get(guid);
                        if (article) {
                            article.hasContent = false;
                            article.autoFetched = false;
                            article.bodyPruned = true;
                        }
                        const copy = articleCopyByGuid.get(guid);
                        if (copy) {
                            copy.hasContent = false;
                        }
                        return;
                    }
                    if (newKey !== oldKey) {
                        monthOf.set(guid, newKey);
                        this.dirtyContentMonths.add(id + "@" + oldKey);
                        this.dirtyContentMonths.add(id + "@" + newKey);
                    }
                });
            }
            prevContentShards.forEach((key) => {
                if (!keepShards.has(key) || !isChunkShard(key)) {
                    jobs.push(this.queueRemove(contentsShardFile(id, key)));
                    this.contentShardSig.delete(id + "@" + key);
                    this.dirtyContentMonths.delete(id + "@" + key);
                    const loaded = this.contentsMonths.get(id);
                    if (loaded) {
                        loaded.delete(key);
                    }
                }
            });
            if (feed.legacyContents || prevContentShards.some((k) => !isChunkShard(k))) {
                jobs.push(this.queueRemove(contentsFile(id)));
                feed.legacyContents = false;
            }
            // 保留分片里仍有正文的，标记重写（指纹没变会自动跳过）
            if (monthOf && store) {
                monthOf.forEach((key, guid) => {
                    if (keepShards.has(key) && store[guid] !== undefined) {
                        this.dirtyContentMonths.add(id + "@" + key);
                    }
                });
            }
            feed.contentShards = prevContentShards.filter((k) => keepShards.has(k) && isChunkShard(k));
            if (!this.shardSig) {
                this.shardSig = new Map();
            }
            chunks.forEach((list, i) => {
                const key = shards[i];
                // 分片指纹：条数 + 每条的状态位。没变就不重写
                let raw = list.length + ":";
                for (let j = 0; j < list.length; j++) {
                    const a = list[j];
                    raw += (a.id || "") + (a.read ? 1 : 0) + (a.starred ? 1 : 0) +
                        (a.docId ? 1 : 0) + (a.hasContent ? 1 : 0) + ";";
                }
                const sigKey = id + "@" + key;
                const sig = hashStr(raw);
                if (this.shardSig.get(sigKey) === sig) {
                    return;
                }
                this.shardSig.set(sigKey, sig);
                jobs.push(this.queueWrite(itemsFile(id, key), {feedId: id, month: key, articles: list}));
            });
            const prevShards = Array.isArray(feed.shards) ? feed.shards : [];
            prevShards.forEach((key) => {
                if (shards.indexOf(key) < 0) {
                    jobs.push(this.queueRemove(itemsFile(id, key)));
                    this.shardSig.delete(id + "@" + key);
                }
            });
            if (feed.legacyItems || prevShards.some((k) => !isChunkShard(k))) {
                jobs.push(this.queueRemove(itemsFile(id)));
                feed.legacyItems = false;
            }
            feed.shards = shards;
            (feed.articles || []).forEach((a) => {
                if (a) {
                    a._shardKey = (a.guid && chunkOf.get(a.guid)) || "";
                }
            });
        }
        // 只写本轮真正改动过的月份：没读进内存的分片不会被误删
        const pendingMonths = this.dirtyContentMonths;
        this.dirtyContentMonths = new Set();
        if (pendingMonths && pendingMonths.size) {
            const byFeed = new Map();
            pendingMonths.forEach((key) => {
                const at = key.indexOf("@");
                if (at < 0) {
                    return;
                }
                const id = key.slice(0, at);
                const month = key.slice(at + 1);
                if (!byFeed.has(id)) {
                    byFeed.set(id, new Set());
                }
                byFeed.get(id).add(month);
            });
            if (!this.contentShardSig) {
                this.contentShardSig = new Map();
            }
            byFeed.forEach((months, id) => {
                const feed = this.feedById(id);
                const store = this.contents[id];
                const monthOf = this.contentMonthOf.get(id);
                if (!feed || !store || !monthOf) {
                    return;
                }
                const shards = new Set(Array.isArray(feed.contentShards) ? feed.contentShards : []);
                months.forEach((month) => {
                    const items = {};
                    monthOf.forEach((m, guid) => {
                        if (m === month && store[guid] !== undefined) {
                            items[guid] = store[guid];
                        }
                    });
                    const guids = Object.keys(items);
                    if (!guids.length) {
                        // 这个月的正文被清空了：删掉分片
                        if (shards.has(month)) {
                            jobs.push(this.queueRemove(contentsShardFile(id, month)));
                            shards.delete(month);
                        }
                        this.contentShardSig.delete(id + "@" + month);
                        const loaded = this.contentsMonths.get(id);
                        if (loaded) {
                            loaded.delete(month);
                        }
                        return;
                    }
                    let sum = 0;
                    guids.forEach((g) => {
                        sum += (items[g] || "").length;
                    });
                    const sigKey = id + "@" + month;
                    const sig = guids.length + ":" + sum;
                    // 条数和总长度都没变，说明这份分片内容没动过，跳过写盘
                    if (this.contentShardSig.get(sigKey) === sig) {
                        shards.add(month);
                        return;
                    }
                    this.contentShardSig.set(sigKey, sig);
                    shards.add(month);
                    jobs.push(this.queueWrite(contentsShardFile(id, month), {feedId: id, month: month, items: items}));
                });
                feed.contentShards = Array.from(shards).sort();
                if (feed.legacyContents) {
                    jobs.push(this.queueRemove(contentsFile(id)));
                    feed.legacyContents = false;
                }
            });
        }
        // ===== 拆分存储（meta v4）：每源一个 feed_<id>.json =====
        // 目录文件只留 settings/folders/views/deletedUrls/knownIds，体积从 40KB+ 降到几 KB；
        // 每个源独立一个文件，多端各自增删源时互不覆盖（冲突粒度降到单源）。
        if (!this.feedMetaSig) {
            this.feedMetaSig = new Map();
        }
        const currentIds = new Set();
        this.store.feeds.forEach((feed) => {
            currentIds.add(feed.id);
            const one = this.metaFeed(feed);
            const sig = hashStr(JSON.stringify(one));
            // 指纹未变则不重写：标已读/星标时元数据其实没变，不必刷文件
            if (this.dirtyFeeds.has(feed.id) || this.feedMetaSig.get(feed.id) !== sig) {
                this.feedMetaSig.set(feed.id, sig);
                jobs.push(this.queueWrite(feedMetaFile(feed.id), one).then((ok) => {
                    // 写失败则清指纹，下次仍会重试
                    if (ok === false) {
                        this.feedMetaSig.delete(feed.id);
                    }
                }));
            }
        });
        // 已删除的源：清掉残留的拆分文件。
        // metaWriteBlocked 时（枚举失败）不做删除，也不整写目录，避免把空清单当真相误删。
        if (!this.metaWriteBlocked) {
            this.knownFeedIds.forEach((id) => {
                if (!currentIds.has(id)) {
                    jobs.push(this.queueRemove(feedMetaFile(id)));
                    this.feedMetaSig.delete(id);
                }
            });
            this.knownFeedIds = new Set(currentIds);
        }
        this.dirtyFeeds.clear();
        // 目录文件：不再内联 feeds 元数据，只保留目录级信息
        const meta = {
            version: META_VERSION_SPLIT,
            settings: this.store.settings,
            folders: this.store.folders,
            views: this.store.views || [],
            deletedUrls: this.store.deletedUrls || {},
            clearedAt: this.store.clearedAt || 0,
            // 记下当前存在的源 id，下次启动才能发现「已消失的源」并清掉其残留文件
            knownIds: Array.from(currentIds),
        };
        // 目录指纹：没变就不重写（目录文件很小，但仍避免无意义的同步流量）
        const metaSig = hashStr(JSON.stringify(meta));
        if (!this.metaWriteBlocked && this.metaSig !== metaSig) {
            jobs.push(this.queueWrite(FILE_META, meta).then((ok) => {
                // 写成功才记住指纹；失败则清空，下次仍会重试
                this.metaSig = ok === false ? undefined : metaSig;
            }));
        }
        // 写盘并发由 queueWrite / queueRemove 内部的全局闸门控制
        const done = Promise.all(jobs.map((p) => Promise.resolve(p).catch(() => undefined)));
        // 落盘完成后做一次内存正文的 LRU 卸载（预览中的源、脏数据、正在用的源不动）
        done.then(() => this.unloadIdleContents()).catch(() => undefined);
        return done;
    }

    // 视图模型：内置视图的规则固定，但名称/图标可以自定义；这里同时兜底损坏数据
    ensureViews() {
        const presetIds = new Set(["all", "starred", "later"]);
        const presets = [
            {id: "all", icon: "iconInbox", type: "all"},
            {id: "starred", icon: "iconStar", type: "starred"},
            {id: "later", icon: "iconBookmark", type: "later"},
        ];
        const raw = Array.isArray(this.store.views) ? this.store.views : [];
        let changed = !Array.isArray(this.store.views);
        const old = new Map(raw.map((v) => [v.id, v]));
        // 内置视图永远排在最前，自定义视图保持原有顺序
        const views = presets.map((p) => {
            const exist = old.get(p.id);
            if (!exist) {
                changed = true;
                return {id: p.id, name: "", icon: p.icon, rule: {type: p.type}, system: true};
            }
            if (!exist.rule || exist.rule.type !== p.type) {
                exist.rule = {type: p.type};
                changed = true;
            }
            if (exist.system !== true) {
                exist.system = true;
                changed = true;
            }
            if (!exist.icon) {
                exist.icon = p.icon;
                changed = true;
            }
            return exist;
        });
        raw.forEach((v) => {
            if (!v || presetIds.has(v.id)) {
                return;
            }
            if (!v.rule || !v.rule.type) {
                v.rule = {type: "custom"};
                changed = true;
            }
            if (!v.icon) {
                v.icon = "iconFocus";
                changed = true;
            }
            views.push(v);
        });
        this.store.views = views;
        const ui = this.store.ui;
        if (ui) {
            // 旧的 activeKind 迁移：filter -> view；稍后读伪源 -> 内置视图
            if (ui.activeKind === "filter") {
                ui.activeKind = "view";
                changed = true;
            }
            if (ui.activeKind === "feed" && ui.activeId === LATER_ID) {
                ui.activeKind = "view";
                ui.activeId = "later";
                changed = true;
            }
            if (ui.activeKind === "view" && !views.some((v) => v.id === ui.activeId)) {
                ui.activeId = "all";
                changed = true;
            }
        }
        if (changed) {
            this.save();
        }
    }

    ensureLaterFeed() {
        const exist = this.feedById(LATER_ID);
        if (exist) {
            exist.isLater = true;
            return exist;
        }
        const feed = {
            id: LATER_ID,
            url: "",
            title: this.i18n.readLater,
            folderId: "",
            iconUrl: "",
            siteUrl: "",
            articles: [],
            _loaded: true,
            lastFetched: 0,
            error: "",
            etag: "",
            lastModified: "",
            isLater: true,
        };
        this.store.feeds.unshift(feed);
        this.dirtyItems.add(LATER_ID);
        this.save();
        return feed;
    }

    extractTitle(html) {
        try {
            const doc = new DOMParser().parseFromString(String(html), "text/html");
            const el = doc.querySelector("title");
            if (el && el.textContent) {
                return el.textContent.trim().slice(0, 120);
            }
        } catch (e) {
            return "";
        }
        return "";
    }

    addLaterDialog() {
        const later = this.ensureLaterFeed();
        let busy = false;
        // 抓取期间禁用确定按钮，避免重复提交
        const setBusy = (on) => {
            const btn = this.dialogEl && this.dialogEl.querySelector(".b3-button--text");
            if (btn) {
                btn.disabled = !!on;
            }
        };
        this.showDialog({
            title: this.i18n.addLater,
            fields: [
                {
                    name: "url",
                    type: "url",
                    label: this.i18n.laterUrl,
                    hint: this.i18n.laterUrlHint,
                    placeholder: "https://example.com/post",
                },
                {
                    name: "title",
                    label: this.i18n.laterTitle,
                    hint: this.i18n.laterTitleHint,
                    placeholder: this.i18n.laterTitlePlaceholder,
                },
            ],
            onOk: async (v) => {
                if (busy) {
                    return false;
                }
                // 允许直接粘贴 example.com/post，缺协议时自动补 https://
                const url = this.normalizeLaterUrl(v.url);
                if (!url) {
                    showMessage(this.i18n.invalidUrl);
                    return false;
                }
                if ((later.articles || []).some((a) => a.guid === url)) {
                    showMessage(this.i18n.laterExists);
                    return false;
                }
                busy = true;
                setBusy(true);
                showMessage(this.i18n.fetching);
                let body = "";
                let html = "";
                let extracted = null;
                let failed = false;
                try {
                    const res = await withRetry(() => proxyFetch(url, []), 2);
                    if (res.status && (res.status < 200 || res.status >= 300)) {
                        throw new Error("HTTP " + res.status);
                    }
                    body = res.body || "";
                    extracted = await this.extractReadable(body, url);
                    html = (extracted && extracted.content) || "";
                } catch (e) {
                    // 正文没抓到也先把链接存下，不要让一次网络抖动把用户想读的东西弄丢
                    failed = true;
                }
                const text = plain(html);
                const title = (v.title || "").trim()
                    || (extracted && extracted.title)
                    || (body ? this.extractTitle(body) : "")
                    || url;
                later.articles.unshift({
                    id: uid(),
                    guid: url,
                    title: title,
                    link: url,
                    date: Date.now(),
                    summary: text.slice(0, 300),
                    read: false,
                    starred: false,
                    docId: "",
                    hasContent: !!html,
                    author: (extracted && extracted.byline) || "",
                    site: (extracted && extracted.siteName) || "",
                    excerpt: (extracted && extracted.excerpt) || "",
                    audio: "",
                    audioType: "",
                    video: "",
                    videoType: "",
                });
                later.articles.sort((a, b) => (b.date || 0) - (a.date || 0));
                if (html) {
                    const item = later.articles.find((a) => a.guid === url);
                    const laterStore = await this.ensureContentFor(later, item);
                    const month = this.contentMonthOfArticle(item);
                    laterStore[url] = html;
                    this.contentMonthOf.get(later.id).set(url, month);
                    this.markContentDirty(later, month);
                    this.plainCache.delete(later.id + " " + url);
                }
                this.dirtyItems.add(LATER_ID);
                await this.save();
                this.render();
                showMessage(failed ? this.i18n.laterAddedNoContent : this.i18n.laterAdded);
                return true;
            },
        });
    }

    // 统一收口地址：去空白、缺协议补 https://、只接受 http(s)
    normalizeLaterUrl(value) {
        const text = String(value || "").trim();
        if (!text) {
            return "";
        }
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : "https://" + text;
        try {
            const url = new URL(withScheme);
            if (url.protocol !== "http:" && url.protocol !== "https:") {
                return "";
            }
            return url.href;
        } catch (e) {
            return "";
        }
    }

    toggleAutoFullText(id) {
        const feed = this.feedById(id);
        if (!feed) {
            return;
        }
        feed.autoFullText = !feed.autoFullText;
        this.save();
        this.render();
        showMessage(feed.autoFullText ? this.i18n.autoFullTextOn : this.i18n.autoFullTextOff);
    }

    // 静默抓全文：给源级「自动抓取全文」用，不弹提示、不触发重新渲染
    async fetchFullTextQuiet(feed, article) {
        if (!article || !article.link) {
            return false;
        }
        try {
            const res = await withRetry(() => proxyFetch(article.link, []), 2);
            if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
                return false;
            }
            const extracted = await this.extractReadable(res.body, article.link);
            const html = (extracted && extracted.content) || "";
            if (!html) {
                return false;
            }
            const store = await this.ensureContentFor(feed, article);
            const existing = store[article.guid] || "";
            // 新抓的还不如已有的长（很多源自带全文/长摘要），就不覆盖
            if (existing && plain(existing).length >= plain(html).length) {
                return false;
            }
            const month = this.contentMonthOfArticle(article);
            store[article.guid] = html;
            this.contentMonthOf.get(feed.id).set(article.guid, month);
            this.markContentDirty(feed, month);
            article.hasContent = true;
            article.bodyPruned = false;
            if (!article.summary) {
                article.summary = plain(html).slice(0, 300);
            }
            if (!article.author) {
                article.author = (extracted && extracted.byline) || "";
            }
            if (!article.site) {
                article.site = (extracted && extracted.siteName) || "";
            }
            if (!article.excerpt) {
                article.excerpt = (extracted && extracted.excerpt) || "";
            }
            this.dirtyItems.add(feed.id);
            this.plainCache.delete(feed.id + " " + article.guid);
            return true;
        } catch (e) {
            return false;
        }
    }

    // 按需补正文：源开了「自动抓取全文」时，只在用户真正要看正文时（预览 / 存文档）抓一次。
    // 抓过的文章打标记，之后不再重复请求；失败也不阻塞打开。
    async ensureFullText(feed, article) {
        if (!feed || !feed.autoFullText || !article || !article.link || article.autoFetched) {
            return false;
        }
        article.autoFetched = true;
        this.dirtyItems.add(feed.id);
        const ok = await this.fetchFullTextQuiet(feed, article);
        await this.save();
        return ok;
    }

    // 滴答清单导入后的正文补抓：先让链接落盘，再在后台逐条抓；多次导入会排队处理
    async fillLaterFullText(urls) {
        if (!this.pendingLaterUrls) {
            this.pendingLaterUrls = [];
        }
        (urls || []).forEach((u) => {
            if (u && this.pendingLaterUrls.indexOf(u) < 0) {
                this.pendingLaterUrls.push(u);
            }
        });
        if (this.laterFetching) {
            return;
        }
        this.laterFetching = true;
        try {
            while (this.pendingLaterUrls.length && !this.disposed) {
                const batch = this.pendingLaterUrls.splice(0, this.pendingLaterUrls.length);
                const later = this.feedById(LATER_ID);
                if (!later) {
                    break;
                }
                const byGuid = new Map((later.articles || []).map((a) => [a.guid, a]));
                const articles = batch.map((u) => byGuid.get(u)).filter(Boolean);
                await runPool(articles, 2, async (a) => {
                    if (this.disposed) {
                        return;
                    }
                    a.autoFetched = true;
                    await this.fetchFullTextQuiet(later, a);
                });
                this.dirtyItems.add(LATER_ID);
                // 每批抓完就存一次，避免中途退出丢掉已抓到的正文
                await this.saveNow();
                if (this.rendered && !this.disposed) {
                    this.render();
                }
            }
        } finally {
            this.laterFetching = false;
        }
    }

    // 归一化订阅源地址：协议、大小写、默认端口、末尾斜杠都不应造成「同一个源」
    normalizeFeedUrl(url) {
        const text = String(url || "").trim();
        if (!text) {
            return "";
        }
        const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : "https://" + text;
        try {
            const u = new URL(withScheme);
            const path = u.pathname.replace(/\/+$/, "");
            return (u.hostname + path + u.search).toLowerCase();
        } catch (e) {
            return text.toLowerCase();
        }
    }

    findFeedByUrl(url) {
        const key = this.normalizeFeedUrl(url);
        if (!key) {
            return null;
        }
        return this.data.feeds.find((f) => f.url && this.normalizeFeedUrl(f.url) === key) || null;
    }

    // 删除墓碑：新格式键 + 旧格式（完整 URL 小写）兼容
    feedTombstoned(url) {
        const dict = this.store.deletedUrls || {};
        if (!url) {
            return false;
        }
        return !!(dict[this.normalizeFeedUrl(url)] || dict[String(url).trim().toLowerCase()]);
    }

    feedById(id) {
        return this.data.feeds.find((f) => f.id === id) || null;
    }

    folderById(id) {
        return this.data.folders.find((f) => f.id === id) || null;
    }

    // 侧栏只区分「有未读 / 无未读」，找到第一条即可停止扫描
    hasUnread(feed) {
        return (feed.articles || []).some((a) => !a.read);
    }

    isNarrow() {
        const width = this.dockEl ? this.dockEl.clientWidth : 0;
        return width > 0 && width < 300;
    }

    setupSizeObserver() {
        if (this.sizeObserver || !this.dockEl || typeof ResizeObserver === "undefined") {
            return;
        }
        this.wasNarrow = this.isNarrow();
        this.sizeObserver = new ResizeObserver(() => {
            if (this.disposed) {
                return;
            }
            this.alignHeaderLeft();
            const narrow = this.isNarrow();
            if (narrow === this.wasNarrow) {
                return;
            }
            this.wasNarrow = narrow;
            this.safeRender();
        });
        try {
            this.sizeObserver.observe(this.dockEl);
        } catch (e) {
            this.sizeObserver = null;
        }
    }

    setupDockObserver() {
        if (this.dockObserver || !this.dockEl || typeof IntersectionObserver === "undefined") {
            return;
        }
        this.dockObserver = new IntersectionObserver((entries) => {
            if (this.disposed) {
                return;
            }
            entries.forEach((entry) => {
                this.dockVisible = !!entry.isIntersecting;
                if (entry.isIntersecting) {
                    this.autoRefresh();
                    this.alignHeaderLeft();
                }
            });
        }, {threshold: 0.01});
        try {
            this.dockObserver.observe(this.dockEl);
        } catch (e) {
            this.dockObserver = null;
        }
    }

    // 上次拉取时间以本机持久化值为准，重启后仍然生效
    lastRefreshAt() {
        return Number(this.data.ui && this.data.ui.lastRefreshAt) || 0;
    }

    autoRefresh() {
        const settings = this.data.settings;
        if (!settings.autoRefresh || this.refreshing || !this.data.feeds.some((f) => f.url)) {
            return;
        }
        // 间隔统一由 refreshMinutes 决定：启动检查 / 后台巡检 / 打开面板都走这里
        const minutes = Math.max(30, parseInt(settings.refreshMinutes, 10) || 1440);
        if (Date.now() - this.lastRefreshAt() < minutes * 60000) {
            return;
        }
        this.refreshFeeds(true);
    }

    // 只排一个「到点才醒」的定时器：间隔最短 30 分钟，没必要每分钟轮询
    scheduleNextRefresh() {
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = null;
        }
        if (this.disposed || !this.data || !this.data.settings || this.data.settings.autoRefresh === false) {
            return;
        }
        const minutes = Math.max(30, parseInt(this.data.settings.refreshMinutes, 10) || 1440);
        // 相位抖动 0–5 分钟：电脑/手机两端都装本插件时避免同一时刻开刷，
        // 双端同时写分片再互相同步，容易触发内核「检测到工作空间文件被修改」
        const jitter = Math.floor(Math.random() * 5 * 60000);
        const wait = Math.max(60000, this.lastRefreshAt() + minutes * 60000 + jitter - Date.now());
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = null;
            this.autoRefresh();
            this.scheduleNextRefresh();
        }, wait);
    }

    // 刷新中再点一次刷新按钮 = 中止（当前正在请求的源会等它返回，不再发起新的）
    cancelRefresh() {
        if (!this.refreshing) {
            return;
        }
        // 立即失效本轮刷新：排队任务不再启动，界面马上恢复；在飞请求的结果仍会合并落盘
        this.refreshRunId = (this.refreshRunId || 0) + 1;
        this.refreshCancel = true;
        this.refreshing = false;
        this.setRefreshBusy(false);
        showMessage(this.i18n.refreshCanceled);
    }

    async loadNotebooks() {
        try {
            const resp = await apiPost("/api/notebook/lsNotebooks", {});
            const list = (resp && resp.code === 0 && resp.data && resp.data.notebooks) || [];
            this.notebooks = list.filter((n) => !n.closed);
        } catch (e) {
            this.notebooks = [];
        }
        return this.notebooks;
    }

    async setupSetting() {
        await this.loadNotebooks();
        const select = document.createElement("select");
        select.className = "b3-select fn__block";
        this.notebooks.forEach((n) => {
            const o = document.createElement("option");
            o.value = n.id;
            o.textContent = n.name;
            select.appendChild(o);
        });
        select.value = this.data.settings.notebook || "";

        const rootInput = document.createElement("input");
        rootInput.className = "b3-text-field fn__block";
        rootInput.value = this.data.settings.rootTitle || "RSS";
        rootInput.placeholder = this.i18n.settingRootTitlePlaceholder;

        const openCheck = document.createElement("input");
        openCheck.type = "checkbox";
        // 原生开关样式：思源设置面板同款（input.b3-switch + fn__flex-center）
        openCheck.className = "b3-switch fn__flex-center";
        openCheck.checked = this.data.settings.openAfterSave !== false;

        const refreshCheck = document.createElement("input");
        refreshCheck.type = "checkbox";
        refreshCheck.className = "b3-switch fn__flex-center";
        refreshCheck.checked = this.data.settings.autoRefresh !== false;

        // 刷新间隔：只用预设档位，且不再提供「只手动」——那个由上面的开关表达
        const refreshSelect = document.createElement("select");
        refreshSelect.className = "b3-select fn__block";
        const REFRESH_OPTIONS = [30, 60, 180, 720, 1440, 4320, 10080];
        REFRESH_OPTIONS.forEach((minutes) => {
            const o = document.createElement("option");
            o.value = String(minutes);
            o.textContent = minutes < 60
                ? this.i18n.settingRefreshMinutes.replace("{n}", String(minutes))
                : minutes < 1440
                    ? this.i18n.settingRefreshHours.replace("{n}", String(Math.round(minutes / 60)))
                    : this.i18n.settingRefreshDays.replace("{n}", String(Math.round(minutes / 1440)));
            refreshSelect.appendChild(o);
        });
        const savedMinutes = parseInt(this.data.settings.refreshMinutes, 10) || 1440;
        refreshSelect.value = String(REFRESH_OPTIONS.indexOf(savedMinutes) >= 0 ? savedMinutes : 1440);

        const embedCheck = document.createElement("input");
        embedCheck.type = "checkbox";
        embedCheck.className = "b3-switch fn__flex-center";
        embedCheck.checked = this.data.settings.embedVideo !== false;

        // 预览页键盘翻页：焦点在侧栏面板内时 ↑↓ 翻页、←→ 上一篇/下一篇
        const previewKeysCheck = document.createElement("input");
        previewKeysCheck.type = "checkbox";
        previewKeysCheck.className = "b3-switch fn__flex-center";
        previewKeysCheck.checked = this.data.settings.previewKeys !== false;

        const translateSelect = document.createElement("select");
        translateSelect.className = "b3-select fn__block";
        [
            {value: "microsoft", label: this.i18n.translateEngineMicrosoft},
            {value: "siyuan", label: this.i18n.translateEngineSiyuan},
        ].forEach((item) => {
            const o = document.createElement("option");
            o.value = item.value;
            o.textContent = item.label;
            translateSelect.appendChild(o);
        });
        translateSelect.value = this.data.settings.translateEngine === "siyuan" ? "siyuan" : "microsoft";

        const didaTokenInput = document.createElement("input");
        didaTokenInput.className = "b3-text-field fn__block";
        didaTokenInput.value = this.data.settings.didaToken || "";

        const didaProjectsInput = document.createElement("input");
        didaProjectsInput.className = "b3-text-field fn__block";
        didaProjectsInput.value = this.data.settings.didaProjectIds || "";
        didaProjectsInput.placeholder = this.i18n.settingDidaProjectsPlaceholder;

        const didaAutoCheck = document.createElement("input");
        didaAutoCheck.type = "checkbox";
        didaAutoCheck.className = "b3-switch fn__flex-center";
        didaAutoCheck.checked = this.data.settings.didaAutoImport !== false;

        const didaMarkCheck = document.createElement("input");
        didaMarkCheck.type = "checkbox";
        didaMarkCheck.className = "b3-switch fn__flex-center";
        didaMarkCheck.checked = this.data.settings.didaMarkDone !== false;

        const templateInput = document.createElement("textarea");
        templateInput.className = "b3-text-field fn__block";
        templateInput.rows = 3;
        templateInput.value = this.data.settings.template || "";
        templateInput.placeholder = "> {{ feed }} · {{ date }}\n> {{ link }}\n\n{{ content }}";

        this.setting = new Setting({
            confirmCallback: async () => {
                const raw = (rootInput.value || "").trim();
                let notebook = select.value || "";
                let rootError = false;
                if (isDocId(raw)) {
                    // 填的是文档 ID：按 ID 解析真实路径，笔记本跟随文档所在位置
                    const info = await this.getDocInfoById(raw);
                    if (!info) {
                        rootError = true;
                        showMessage(this.i18n.settingRootDocMissing);
                    } else {
                        this.data.settings.rootDocId = info.id;
                        this.data.settings.rootTitle = info.title || "RSS";
                        notebook = info.box || notebook;
                        if (notebook) {
                            if (!select.querySelector('option[value="' + notebook + '"]')) {
                                const o = document.createElement("option");
                                o.value = notebook;
                                o.textContent = notebook;
                                select.appendChild(o);
                            }
                            select.value = notebook;
                        }
                    }
                } else {
                    this.data.settings.rootDocId = "";
                    this.data.settings.rootTitle = raw || "RSS";
                }
                if (!rootError) {
                    this.data.settings.notebook = notebook;
                }
                this.data.settings.openAfterSave = !!openCheck.checked;
                this.data.settings.autoRefresh = !!refreshCheck.checked;
                this.data.settings.refreshMinutes = Math.max(30, parseInt(refreshSelect.value, 10) || 1440);
                this.data.settings.embedVideo = !!embedCheck.checked;
                this.data.settings.previewKeys = !!previewKeysCheck.checked;
                this.data.settings.translateEngine = translateSelect.value === "siyuan" ? "siyuan" : "microsoft";
                this.data.settings.didaToken = (didaTokenInput.value || "").trim();
                this.data.settings.didaProjectIds = (didaProjectsInput.value || "").trim();
                this.data.settings.didaAutoImport = !!didaAutoCheck.checked;
                this.data.settings.didaMarkDone = !!didaMarkCheck.checked;
                this.data.settings.template = templateInput.value || "";
                this.clearPathCache();
                // 间隔或开关可能变了，重新排巡检时间
                this.scheduleNextRefresh();
                await this.saveNow();
                showMessage(this.i18n.settingsSaved);
                if (this.rendered) {
                    this.render();
                }
            },
        });
        this.addSettingHeading(this.i18n.settingGroupReading);
        this.setting.addItem({
            title: this.i18n.settingAutoRefresh,
            description: this.i18n.settingAutoRefreshHint,
            createActionElement: () => refreshCheck,
        });
        this.setting.addItem({
            title: this.i18n.settingRefreshInterval,
            description: this.i18n.settingRefreshIntervalHint,
            createActionElement: () => refreshSelect,
        });
        this.setting.addItem({
            title: this.i18n.settingEmbed,
            description: this.i18n.settingEmbedHint,
            createActionElement: () => embedCheck,
        });
        this.setting.addItem({
            title: this.i18n.settingPreviewKeys,
            description: this.i18n.settingPreviewKeysHint,
            createActionElement: () => previewKeysCheck,
        });
        this.setting.addItem({
            title: this.i18n.settingTranslateEngine,
            description: this.i18n.settingTranslateEngineHint,
            createActionElement: () => translateSelect,
        });
        this.addSettingHeading(this.i18n.settingGroupSave);
        this.setting.addItem({
            title: this.i18n.settingNotebook,
            description: this.i18n.settingNotebookHint,
            createActionElement: () => select,
        });
        this.setting.addItem({
            title: this.i18n.settingRootTitle,
            description: this.i18n.settingRootTitleHint,
            createActionElement: () => rootInput,
        });
        this.setting.addItem({
            title: this.i18n.settingOpenAfterSave,
            createActionElement: () => openCheck,
        });
        this.setting.addItem({
            title: this.i18n.settingTemplate,
            description: this.i18n.settingTemplateHint,
            createActionElement: () => templateInput,
        });
        this.addSettingHeading(this.i18n.settingGroupDida);
        this.setting.addItem({
            title: this.i18n.settingDidaToken,
            description: this.i18n.settingDidaTokenHint,
            createActionElement: () => didaTokenInput,
        });
        this.setting.addItem({
            title: this.i18n.settingDidaProjects,
            description: this.i18n.settingDidaProjectsHint,
            createActionElement: () => didaProjectsInput,
        });
        this.setting.addItem({
            title: this.i18n.settingDidaAutoImport,
            description: this.i18n.settingDidaAutoImportHint,
            createActionElement: () => didaAutoCheck,
        });
        this.setting.addItem({
            title: this.i18n.settingDidaMarkDone,
            createActionElement: () => didaMarkCheck,
        });
    }

    // 原生 Setting 不支持分组头：加一个只有标题、没有控件的行，并打上 rss-setting-heading 类。
    addSettingHeading(text) {
        if (!text) {
            return;
        }
        try {
            this.setting.addItem({
                title: text,
                createActionElement: () => document.createElement("span"),
            });
            const rows = this.setting.element.querySelectorAll(".b3-label");
            const row = rows[rows.length - 1];
            if (row) {
                row.classList.add("rss-setting-heading");
            }
        } catch (e) {
            // 忽略：分组头仅用于视觉分层
        }
    }

    closeDialog() {
        if (this.dialogObj) {
            try {
                this.dialogObj.destroy();
            } catch (e) {
                // ignore
            }
            this.dialogObj = null;
        }
        this.dialogEl = null;
    }

    isMobileUI() {
        try {
            if (typeof siyuan.getFrontend === "function") {
                const frontend = siyuan.getFrontend();
                if (frontend === "mobile" || frontend === "browser-mobile") {
                    return true;
                }
            }
        } catch (e) {
            // ignore
        }
        return document.body.classList.contains("body--mobile");
    }

    showDialog(options) {
        this.closeDialog();
        const fields = options.fields || [];
        let html = '<div class="b3-dialog__content rss-dialog-fields">';
        fields.forEach((f, i) => {
            // 原生设置面板同款行结构：label.b3-label > 标题/说明(.b3-label__text) + 控件；
            // 外层用 label 包裹，点标题即可聚焦控件，布局保持纵向（textarea/icon 选择器需要）
            html += '<label class="b3-label fn__block rss-field">';
            html += '<div class="fn__flex-1"><div class="b3-label__text rss-field__label">' + esc(f.label || "") + "</div>";
            if (f.hint) {
                html += '<div class="b3-label__text rss-field__hint">' + esc(f.hint) + "</div>";
            }
            html += "</div>";
            if (f.type === "select") {
                html += '<select class="b3-select fn__block" data-field="' + i + '">' +
                    (f.options || []).map((o) => '<option value="' + esc(o.value) + '">' + esc(o.label) + "</option>").join("") +
                    "</select>";
            } else if (f.type === "icon") {
                // 图标选择器：隐藏域存值，网格里点选，顶部可按名称过滤
                html += '<input type="hidden" data-field="' + i + '">' +
                    '<input class="b3-text-field rss-iconpick__search" data-icon-search="' + i +
                    '" placeholder="' + esc(this.i18n.viewIconSearch) + '">' +
                    '<div class="rss-iconpick" data-picker="' + i + '">' +
                    (f.options || allViewIcons()).map((name) => '<span class="block__icon block__icon--show ariaLabel rss-iconpick__item"' +
                        ' data-icon="' + esc(name) + '" aria-label="' + esc(name) + '" title="' + esc(name) + '">' +
                        '<svg><use xlink:href="#' + esc(name) + '"></use></svg></span>').join("") +
                    "</div>";
            } else if (f.type === "textarea") {
                html += '<textarea class="b3-text-field fn__block" rows="6" data-field="' + i + '"></textarea>';
            } else {
                html += '<input class="b3-text-field fn__block" type="' + esc(f.type || "text") + '" data-field="' + i + '">';
            }
            html += "</label>";
        });
        html += '</div><div class="b3-dialog__action">' +
            '<button class="b3-button b3-button--cancel">' + esc(this.i18n.cancel) + "</button>" +
            '<div class="fn__space"></div>' +
            '<button class="b3-button b3-button--text">' + esc(this.i18n.ok) + "</button></div>";
        const dialog = new Dialog({
            title: options.title || "",
            content: html,
            width: this.isMobileUI() ? "92vw" : "460px",
        });
        this.dialogObj = dialog;
        this.dialogEl = dialog.element;
        const inputs = [];
        fields.forEach((f, i) => {
            const el = dialog.element.querySelector('[data-field="' + i + '"]');
            if (el) {
                if (f.value != null) {
                    el.value = f.value;
                }
                if (f.placeholder) {
                    el.placeholder = f.placeholder;
                }
            }
            inputs.push(el);
        });
        // 图标选择器：点一下把图标名写进隐藏域，并高亮当前选中项
        fields.forEach((f, i) => {
            if (f.type !== "icon") {
                return;
            }
            const wrap = dialog.element.querySelector('.rss-iconpick[data-picker="' + i + '"]');
            if (!wrap) {
                return;
            }
            const mark = () => {
                Array.prototype.forEach.call(wrap.querySelectorAll(".rss-iconpick__item"), (item) => {
                    const on = item.getAttribute("data-icon") === (inputs[i] ? inputs[i].value : "");
                    item.classList.toggle("block__icon--active", on);
                    item.setAttribute("aria-pressed", on ? "true" : "false");
                });
            };
            wrap.addEventListener("click", (e) => {
                const item = e.target && e.target.closest ? e.target.closest(".rss-iconpick__item") : null;
                if (!item || !inputs[i]) {
                    return;
                }
                inputs[i].value = item.getAttribute("data-icon") || "";
                mark();
            });
            const search = dialog.element.querySelector('[data-icon-search="' + i + '"]');
            if (search) {
                search.addEventListener("input", () => {
                    const q = search.value.trim().toLowerCase();
                    Array.prototype.forEach.call(wrap.querySelectorAll(".rss-iconpick__item"), (item) => {
                        const name = (item.getAttribute("data-icon") || "").toLowerCase();
                        item.classList.toggle("fn__none", !!q && name.indexOf(q) < 0);
                    });
                });
            }
            mark();
        });
        const cancelBtn = dialog.element.querySelector(".b3-button--cancel");
        const okBtn = dialog.element.querySelector(".b3-button--text");
        const submit = async () => {
            const values = {};
            fields.forEach((f, i) => {
                values[f.name] = (inputs[i] && inputs[i].value ? inputs[i].value : "").trim();
            });
            const keep = await options.onOk(values);
            if (keep !== false) {
                this.closeDialog();
            }
        };
        if (cancelBtn) {
            cancelBtn.addEventListener("click", () => this.closeDialog());
        }
        if (okBtn) {
            okBtn.addEventListener("click", submit);
        }
        if (inputs[0] && inputs[0].tagName !== "SELECT") {
            dialog.bindInput(inputs[0], submit);
            inputs[0].focus();
        }
    }

    listTitle() {
        const ui = this.data.ui;
        if (ui.activeKind === "view") {
            const v = this.viewById(ui.activeId);
            return v ? this.viewName(v) : this.i18n.filterAll;
        }
        if (ui.activeKind === "folder") {
            const f = this.folderById(ui.activeId);
            return f ? f.name : "";
        }
        const feed = this.feedById(ui.activeId);
        return feed ? feed.title : "";
    }

    safeRender() {
        try {
            this.render();
        } catch (e) {
            const msg = (e && e.message) || String(e);
            if (this.dockEl) {
                this.dockEl.innerHTML = '<div class="rss-panel"><div class="rss-empty">' + esc(msg) + "</div></div>";
            }
            showMessage("[rss-reader] " + msg);
        }
    }

    // 当前视图对应的滚动键：树/发现页各一个，列表按「来源 + id」分开。
    currentScrollKey() {
        const ui = (this.data && this.data.ui) || {};
        if (ui.view === "list") {
            return "list|" + (ui.activeKind || "") + "|" + (ui.activeId || "");
        }
        return ui.view || "tree";
    }

    // 文章列表的呈现视图（compact / summary / expanded）按「kind|id」各自记忆，
    // key 与 activeKind/activeId 同源：订阅源、内置视图、自定义视图、文件夹各记各的。
    currentSourceKey() {
        const ui = (this.data && this.data.ui) || {};
        return (ui.activeKind || "") + "|" + (ui.activeId || "");
    }

    currentViewMode() {
        const ui = (this.data && this.data.ui) || {};
        const map = ui.viewModeBySource || {};
        const mode = map[this.currentSourceKey()];
        return mode === "summary" || mode === "expanded" ? mode : "compact";
    }

    setViewMode(mode) {
        const ui = this.data.ui;
        if (!ui) {
            return;
        }
        if (!ui.viewModeBySource || typeof ui.viewModeBySource !== "object") {
            ui.viewModeBySource = {};
        }
        const key = this.currentSourceKey();
        if (mode === "compact") {
            // 默认视图不落盘，避免配置文件膨胀
            delete ui.viewModeBySource[key];
        } else {
            ui.viewModeBySource[key] = mode;
        }
        // 首屏条数随视图密度变化：全文视图每次少加载，摘要视图介于中间
        this.visibleCount = this.pageSizeFor(mode);
        this.save();
        this.renderListBody();
    }

    pageSizeFor(mode) {
        if (mode === "expanded") {
            return 5;
        }
        if (mode === "summary") {
            return 20;
        }
        return 40;
    }

    rememberScroll(key, el) {
        if (key && el && typeof el.scrollTop === "number") {
            this.scrollMem.set(key, el.scrollTop);
        }
    }

    restoreScroll(key, el) {
        if (!key || !el) {
            return;
        }
        const top = this.scrollMem.get(key) || 0;
        if (top > 0) {
            el.scrollTop = top;
        }
    }

    // 顶栏标题左对齐：思源原生 .block__icons 自带左内边距（桌面 8px、移动端更宽），
    // 而 .rss-icons 与原生规则同权重、加载顺序不定，标题常被推到基准线右侧。
    // CSS 已用 !important 把容器内边距归零，这里再实测一次差值写回 --rss-title-shift，
    // 由 .rss-logo 的 margin-left 抵消，保证标题与文章列表、预览正文严格同一条左边界。
    alignHeaderLeft() {
        const dockEl = this.dockEl;
        if (!dockEl) {
            return;
        }
        if (!dockEl.clientWidth) {
            // 面板不可见时量不到真实位置，先归零，等面板显示后再测
            dockEl.style.setProperty("--rss-title-shift", "0px");
            return;
        }
        const logo = dockEl.querySelector(".rss-logo");
        const logoText = logo ? logo.querySelector(".rss-logo__text") : null;
        if (!logo || !logoText) {
            return;
        }
        const dockStyle = window.getComputedStyle(dockEl);
        const logoStyle = window.getComputedStyle(logo);
        // 基准线：面板内容左边界 + --rss-left（列表行与预览正文都落在这里）
        const baseLeft = dockEl.getBoundingClientRect().left + dockEl.clientLeft +
            (parseFloat(dockStyle.paddingLeft) || 0) +
            (parseFloat(logoStyle.getPropertyValue("--rss-left")) || 12);
        const shift = Math.round((baseLeft - logoText.getBoundingClientRect().left) * 100) / 100;
        dockEl.style.setProperty("--rss-title-shift", shift + "px");
    }

    render() {
        if (!this.dockEl || this.disposed) {
            return;
        }
        // ui 缺失时补齐，避免历史数据异常导致整体白屏。
        if (!this.data || !this.data.ui) {
            this.store.ui = DEFAULT_DATA().ui;
            this.data = this.store;
        }
        if (this.preview) {
            this.renderPreview();
            return;
        }
        const isList = this.data.ui.view === "list";
        const isDiscover = this.data.ui.view === "discover";
        const svg = (id) => '<svg><use xlink:href="#' + id + '"></use></svg>';
        const btn = (act, label, inner, active) => '<span class="block__icon block__icon--show ariaLabel' +
            (active ? " block__icon--active" : "") +
            '" data-act="' + act + '" aria-label="' + esc(label) + '"' + (active ? ' aria-pressed="true"' : "") + ">" +
            inner + "</span>";
        const space = '<span class="fn__space"></span>';
        const minBtn = '<span data-type="min" class="block__icon block__icon--show ariaLabel" data-position="north" aria-label="' +
            esc(this.i18n.minimize) + '"><svg><use xlink:href="#iconMin"></use></svg></span>';
        const actions = isDiscover
            ? btn("back", this.i18n.back, svg("iconLeft"))
            : isList
            ? (this.selectMode
                ? btn("select-all", this.i18n.selectAll, svg("iconSelectAll")) + space +
                  btn("batch-menu", this.i18n.more, svg("iconMore")) + space +
                  btn("exit-select", this.i18n.exitSelect, svg("iconClose"))
                : btn("back", this.i18n.back, svg("iconLeft")) + space +
                  btn("search", this.i18n.search, svg("iconSearch"), !!this.data.ui.searchOpen) + space +
                  btn("readfilter-toggle",
                      this.readFilter === "unread" ? this.i18n.readFilterAll : this.i18n.filterUnread,
                      this.readFilter === "unread" ? UNREAD_ICON : RING_ICON,
                      this.readFilter === "unread") + space +
                  btn("markall", this.i18n.markAllRead, svg("iconCheck")) + space +
                  btn("list-menu", this.i18n.more, svg("iconMore")) +
                  (this.isMobileUI() ? "" : space + minBtn))
            : this.feedSelectMode
            ? btn("feed-select-all", this.i18n.selectAll, svg("iconSelectAll")) + space +
              btn("feed-batch-menu", this.i18n.more, svg("iconMore")) + space +
              btn("feed-exit-select", this.i18n.exitSelect, svg("iconClose"))
            : btn("search", this.i18n.search, svg("iconSearch"), !!this.data.ui.searchOpen) + space +
              btn("tree-unread",
                  this.data.ui.treeUnreadOnly ? this.i18n.treeUnreadOff : this.i18n.treeUnreadOnly,
                  this.data.ui.treeUnreadOnly ? UNREAD_ICON : RING_ICON,
                  !!this.data.ui.treeUnreadOnly) + space +
              btn("refresh", this.i18n.refresh, svg("iconRefresh")) + space +
              btn("menu", this.i18n.more, svg("iconMore")) + (this.isMobileUI() ? "" : space + minBtn);
        const titleText = isDiscover
            ? this.i18n.discover
            : isList
            ? (this.selectMode
                ? this.i18n.selectedCount.replace("{n}", String(this.selected.size))
                : this.listTitle())
            : (this.feedSelectMode
                ? this.i18n.selectedCount.replace("{n}", String(this.selectedFeeds.size))
                : this.i18n.dockTitle);
        // 搜索条在主页面（订阅源树）也提供：直接过滤订阅源/文件夹名称
        const searchable = isList || isDiscover || this.data.ui.view === "tree";
        const searchBar = (searchable && (this.data.ui.searchOpen || isDiscover))
            ? '<div class="rss-search"><div class="b3-form__icon">' +
              '<svg class="b3-form__icon-icon"><use xlink:href="#iconSearch"></use></svg>' +
              '<input class="b3-text-field b3-form__icon-input rss-search__input" placeholder="' +
              esc(this.i18n.searchPlaceholder) + '" value="' + esc(isDiscover ? this.discoverQuery : (this.data.ui.query || "")) + '">' +
              "</div></div>"
            : "";
        const prevBody = this.dockEl.querySelector(".rss-body");
        // 旧 DOM 的滚动位置记在「上一个视图键」下，避免树和列表互相污染。
        if (prevBody && this.lastScrollKey) {
            this.rememberScroll(this.lastScrollKey, prevBody);
        }
        this.dockEl.innerHTML =
            '<div class="block__icons rss-icons">' +
            '<div class="block__logo rss-logo' +
            (isList || isDiscover ? " rss-logo--link" : "") + '"' +
            (isList || isDiscover ? ' data-act="up" role="button" tabindex="0" aria-label="' + esc(this.i18n.back) + '"' : "") + ">" +
            '<span class="rss-logo__text">' + esc(titleText) + "</span>" +
            "</div>" +
            '<span class="fn__flex-1 fn__space"></span>' + actions + "</div>" + searchBar +
            '<ul class="rss-body fn__flex-1 b3-list b3-list--background">' + this.bodyHtml() + "</ul>";
        // 重建后按当前视图键恢复自己的滚动位置。
        const nextKey = this.currentScrollKey();
        this.restoreScroll(nextKey, this.dockEl.querySelector(".rss-body"));
        this.lastScrollKey = nextKey;
        this.alignHeaderLeft();
        // 全文视图：首屏正文分片异步补齐
        if (isList) {
            this.fillExpandedBodies();
        }
        if (!this.clickBound) {
            this.clickBound = true;
            this.dockEl.addEventListener("click", (e) => this.onPanelClick(e));
            // 订阅源行拖拽（仅树视图）：拖到文件夹行=移动分组（原生 .dragover 高亮），
            // 拖到同级源行=按落点上下排序（.dragover__top / .dragover__bottom）
            this.dockEl.addEventListener("dragstart", (e) => {
                const row = e.target && e.target.closest ? e.target.closest('li[data-kind="feed"]') : null;
                if (!row || this.data.ui.view !== "tree" || this.feedSelectMode) {
                    return;
                }
                this.dragFeedId = row.getAttribute("data-id");
                e.dataTransfer.effectAllowed = "move";
                try {
                    e.dataTransfer.setData("text/plain", this.dragFeedId);
                } catch (err) {
                    // 某些环境不允许读 dataTransfer，占位即可
                }
            });
            this.dockEl.addEventListener("dragover", (e) => {
                if (!this.dragFeedId) {
                    return;
                }
                const li = e.target && e.target.closest ? e.target.closest("li[data-kind]") : null;
                if (!li) {
                    return;
                }
                this.clearFeedDropMark();
                const kind = li.getAttribute("data-kind");
                if (kind === "folder") {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    li.classList.add("dragover");
                } else if (kind === "feed" && li.getAttribute("data-id") !== this.dragFeedId) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    const rect = li.getBoundingClientRect();
                    li.classList.add(e.clientY - rect.top < rect.height / 2 ? "dragover__top" : "dragover__bottom");
                }
            });
            this.dockEl.addEventListener("drop", (e) => {
                const dragId = this.dragFeedId;
                this.dragFeedId = "";
                this.clearFeedDropMark();
                if (!dragId) {
                    return;
                }
                e.preventDefault();
                const li = e.target && e.target.closest ? e.target.closest("li[data-kind]") : null;
                if (!li) {
                    return;
                }
                const kind = li.getAttribute("data-kind");
                if (kind === "folder") {
                    this.moveFeedToFolder(dragId, li.getAttribute("data-id"));
                } else if (kind === "feed") {
                    const target = this.feedById(li.getAttribute("data-id"));
                    const drag = this.feedById(dragId);
                    if (!target || !drag) {
                        return;
                    }
                    if ((target.folderId || "") !== (drag.folderId || "")) {
                        // 跨分组：直接落进目标源所在的分组
                        this.moveFeedToFolder(dragId, target.folderId || "");
                    } else {
                        const rect = li.getBoundingClientRect();
                        this.moveFeedOntoFeed(dragId, target.id, e.clientY - rect.top < rect.height / 2);
                    }
                } else {
                    return;
                }
                this.save();
                this.render();
            });
            this.dockEl.addEventListener("dragend", () => {
                this.dragFeedId = "";
                this.clearFeedDropMark();
            });
            // 行菜单：桌面右键、移动端长按（浏览器把长按转成 contextmenu），与书签+ 一致
            this.dockEl.addEventListener("contextmenu", (e) => {
                // 预览正文里的外链：给一个和文档链接菜单一致的操作入口
                const link = e.target && e.target.closest ? e.target.closest(".rss-preview__content a[href]") : null;
                if (link) {
                    e.preventDefault();
                    this.showPreviewLinkMenu(link, e);
                    return;
                }
                const row = e.target && e.target.closest
                    ? e.target.closest('li.rss-article, li[data-kind="feed"], li[data-kind="folder"], li[data-kind="view"]')
                    : null;
                if (!row) {
                    return;
                }
                e.preventDefault();
                this.showRowMenuAt(row, e);
            });
        }
        const searchInput = this.dockEl.querySelector(".rss-search__input");
        if (searchInput && this.pendingSearchFocus) {
            this.pendingSearchFocus = false;
            try {
                searchInput.focus();
            } catch (e) {
                // ignore
            }
        }
        if (searchInput) {
            searchInput.addEventListener("input", () => {
                // 全文检索与发现页目录过滤代价都高，输入统一防抖，避免逐字重建大段 HTML。
                if (this.searchTimer) {
                    clearTimeout(this.searchTimer);
                }
                this.searchTimer = setTimeout(() => {
                    this.searchTimer = null;
                    if (this.disposed || !this.dockEl) {
                        return;
                    }
                    if (this.data.ui.view === "discover") {
                        this.discoverQuery = searchInput.value;
                        const body = this.dockEl.querySelector(".rss-body");
                        if (body) {
                            body.innerHTML = this.discoverBody();
                        }
                        return;
                    }
                    this.data.ui.query = searchInput.value;
                    if (this.data.ui.view === "tree") {
                        // 主页面：搜索词直接过滤订阅源/文件夹名称
                        const body = this.dockEl.querySelector(".rss-body");
                        if (body) {
                            body.innerHTML = this.renderTree();
                        }
                        return;
                    }
                    this.visibleCount = 40;
                    this.renderListBody();
                }, 200);
            });
        }
        this.bindScroll();
        // 重绘会把顶栏按钮重建回「刷新」图标，刷新中要重新标成「中止」
        if (this.refreshing) {
            this.setRefreshBusy(true);
        }
        this.bindFeedIconFallback();
    }

    bodyHtml() {
        const view = this.data.ui.view;
        if (view === "discover") {
            return this.discoverBody();
        }
        return view === "list" ? this.renderList() : this.renderTree();
    }

    // favicon 加载失败时只把图片本身换成地球图标，不清空父节点。
    bindFeedIconFallback() {
        if (!this.dockEl) {
            return;
        }
        Array.prototype.forEach.call(this.dockEl.querySelectorAll("img.rss-feed-icon"), (img) => {
            img.addEventListener("error", () => {
                const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
                const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
                use.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:href", "#iconLink");
                svg.appendChild(use);
                if (img.parentNode) {
                    img.parentNode.replaceChild(svg, img);
                }
            });
        });
    }

    // 只重绘列表区域：标记已读/星标等行内状态不重建顶栏与搜索框，避免闪烁与焦点丢失。
    renderBody() {
        const body = this.dockEl && this.dockEl.querySelector(".rss-body");
        if (!body) {
            this.render();
            return;
        }
        const scroll = body.scrollTop;
        this.scrollMem.set(this.currentScrollKey(), scroll);
        body.innerHTML = this.bodyHtml();
        if (scroll) {
            body.scrollTop = scroll;
        }
        this.bindFeedIconFallback();
    }

    // 刷新过程中按钮图标转圈；此时点击即中止刷新
    setRefreshBusy(busy) {
        const el = this.dockEl && this.dockEl.querySelector('.rss-icons [data-act="refresh"]');
        if (!el) {
            return;
        }
        el.classList.toggle("rss-busy", !!busy);
        const icon = el.querySelector("svg");
        if (icon) {
            icon.classList.toggle("fn__rotate", !!busy);
        }
        el.setAttribute("aria-label", busy ? this.i18n.refreshCancel : this.i18n.refresh);
        if (busy) {
            el.setAttribute("aria-busy", "true");
        } else {
            el.removeAttribute("aria-busy");
        }
    }

    // 未读只用一个小圆点表示，不显示数字；绝对定位在「更多」按钮正下方
    unreadDot(hasUnread) {
        if (!hasUnread) {
            return "";
        }
        const label = this.i18n.unreadCount;
        return '<span class="rss-dot" title="' + esc(label) + '" aria-label="' + esc(label) + '"></span>';
    }

    // 行首占位：完全照搬原生文件树的叶子节点（padding-left 随层级，margin-right 2px）
    leafPad(depth) {
        const d = depth || 0;
        return '<span class="b3-list-item__toggle" style="padding-left:' + (d * 18 || 2) + 'px;margin-right:2px">' +
            '<svg class="b3-list-item__arrow fn__hidden"><use xlink:href="#iconRight"></use></svg></span>';
    }

    // 文件夹的展开/收起按钮，缩进公式与原生文件树完全一致
    treeToggle(kind, id, depth, open) {
        const d = depth || 0;
        return '<span class="b3-list-item__toggle b3-list-item__toggle--hl" style="padding-left:' + (d * 18 || 2) +
            'px;margin-right:2px"' +
            ' data-act="toggle" data-kind="' + esc(kind) + '" data-id="' + esc(id) + '">' +
            '<svg class="b3-list-item__arrow' + (open ? " b3-list-item__arrow--open" : "") +
            '"><use xlink:href="#iconRight"></use></svg></span>';
    }

    row(kind, id, opts) {
        const toggle = opts.children
            ? this.treeToggle(kind, id, opts.depth || 0, opts.open)
            : this.leafPad(opts.depth || 0);
        const graphic = opts.symbol
            ? '<span class="b3-list-item__graphic"><svg><use xlink:href="#' + opts.symbol + '"></use></svg></span>'
            : '<span class="b3-list-item__graphic"></span>';
        // 选中态（参考书签+）：当前打开的节点在树里加原生 b3-list-item--focus，
        // 移动端靠它常显「更多」按钮（见 index.css 的 hover:none 规则）
        const active = this.data.ui.activeKind === kind && this.data.ui.activeId === id;
        return '<li class="b3-list-item b3-list-item--hide-action' +
            (active ? " b3-list-item--focus" : "") + (opts.badge ? " rss-has-dot" : "") + '"' +
            ' data-kind="' + esc(kind) + '" data-id="' + esc(id) + '" data-act="open">' +
            toggle + graphic +
            '<span class="b3-list-item__text">' + esc(opts.label) + "</span>" +
            this.unreadDot(opts.badge) +
            (opts.more ? '<span class="b3-list-item__action" data-act="more" data-kind="' + esc(kind) +
                '" data-id="' + esc(id) + '"><svg><use xlink:href="#iconMore"></use></svg></span>' : "") +
            "</li>";
    }

    feedRow(feed, depth) {
        const n = this.hasUnread(feed);
        // 与 row() 一致：树视图也标出当前打开的订阅源（书签+ 的选中态做法）
        const active = this.data.ui.activeKind === "feed" && this.data.ui.activeId === feed.id;
        const feedSelect = !!this.feedSelectMode && !feed.isLater;
        const picked = feedSelect && this.selectedFeeds.has(feed.id);
        let graphic;
        if (feedSelect) {
            graphic = '<span class="b3-list-item__graphic rss-check"><svg><use xlink:href="#' +
                (picked ? "iconCheck" : "iconUncheck") + '"></use></svg></span>';
        } else {
            const inner = feed.iconUrl
                ? '<img class="rss-feed-icon" loading="lazy" decoding="async" src="' + esc(feed.iconUrl) + '" alt="">'
                : (feed.isLater
                    ? '<svg><use xlink:href="#iconBookmark"></use></svg>'
                    : '<svg><use xlink:href="#iconLink"></use></svg>');
            graphic = '<span class="b3-list-item__graphic"' + (feed.error ? ' style="color:var(--b3-theme-error)"' : "") +
                ">" + inner + "</span>";
        }
        return '<li class="b3-list-item b3-list-item--hide-action' +
            (active ? " b3-list-item--focus" : "") + (feedSelect ? " rss-pickable" : "") + (picked ? " is-selected" : "") +
            (n ? " rss-has-dot" : "") +
            '"' +
            // 树视图的订阅源行可拖拽：拖到文件夹=移动分组，拖到同级源行=手动排序
            (feedSelect ? "" : ' draggable="true"') +
            ' data-kind="feed" data-id="' + esc(feed.id) + '" data-act="' + (feedSelect ? "feed-pick" : "open") + '">' +
            this.leafPad(depth ? 1 : 0) +
            graphic +
            '<span class="b3-list-item__text"' + (feed.error ? ' title="' + esc(feed.error) + '"' : "") + ">" +
            esc(feed.title) + "</span>" +
            this.unreadDot(n) +
            (feedSelect ? "" : '<span class="b3-list-item__action" data-act="more" data-kind="feed" data-id="' + esc(feed.id) +
                '"><svg><use xlink:href="#iconMore"></use></svg></span>') +
            "</li>";
    }

    setTreeSort(mode) {
        this.data.ui.treeSort = mode === "unread" || mode === "recent" || mode === "manual" ? mode : "name";
        this.save();
        this.render();
    }

    // 与 renderTree 同源的分组列表：某个分组（"" = 根级）下的真实订阅源，按当前排序
    feedScopeList(folderId) {
        const key = folderId || "";
        return this.data.feeds
            .filter((f) => !f.isLater && (f.folderId || "") === key)
            .sort(this.treeFeedCmp());
    }

    // 拖拽移动：把订阅源移入文件夹（folderId 传空串 = 移回根级），落到目标分组末尾
    moveFeedToFolder(feedId, folderId) {
        const feed = this.feedById(feedId);
        if (!feed || feed.isLater) {
            return;
        }
        if (folderId && !this.folderById(folderId)) {
            return;
        }
        if ((feed.folderId || "") === (folderId || "")) {
            return;
        }
        feed.folderId = folderId || "";
        const list = this.feedScopeList(folderId || "").filter((f) => f.id !== feedId);
        const maxOrder = list.reduce((m, f) => Math.max(m, Number(f.order) || 0), 0);
        feed.order = maxOrder + 1;
        if (folderId) {
            this.data.ui.expanded[folderId] = true;
        }
    }

    // 拖拽排序：落在同级源行的上半/下半；整组重写 order 并自动切到手动排序
    moveFeedOntoFeed(feedId, targetId, before) {
        const drag = this.feedById(feedId);
        const target = this.feedById(targetId);
        if (!drag || !target || drag === target) {
            return;
        }
        const scope = target.folderId || "";
        const list = this.feedScopeList(scope).filter((f) => f.id !== feedId);
        let idx = list.findIndex((f) => f.id === targetId);
        if (idx < 0) {
            idx = list.length;
        }
        if (!before) {
            idx += 1;
        }
        list.splice(idx, 0, drag);
        drag.folderId = scope;
        list.forEach((f, i) => {
            f.order = i + 1;
        });
        this.data.ui.treeSort = "manual";
    }

    // 拖拽指示：去掉上一轮的原生 dragover 高亮
    clearFeedDropMark() {
        if (!this.dockEl) {
            return;
        }
        Array.prototype.forEach.call(
            this.dockEl.querySelectorAll(".dragover, .dragover__top, .dragover__bottom"),
            (el) => el.classList.remove("dragover", "dragover__top", "dragover__bottom")
        );
    }

    // 主页面订阅源的排序比较器
    treeFeedCmp() {
        const sort = this.data.ui.treeSort || "name";
        const nameCmp = (a, b) => String(a.title || "").localeCompare(String(b.title || ""), "zh-CN");
        // 手动排序：拖拽时写入的 feed.order；没排过的源按名称兜底
        if (sort === "manual") {
            return (a, b) => (Number(a.order) || 0) - (Number(b.order) || 0) || nameCmp(a, b);
        }
        if (sort !== "unread" && sort !== "recent") {
            return nameCmp;
        }
        // 排序前一次性算好未读数 / 最新时间：放在比较器里会随比较次数反复全量扫描
        const stat = new Map();
        (this.data.feeds || []).forEach((f) => {
            let unread = 0;
            let newest = 0;
            (f.articles || []).forEach((a) => {
                if (!a.read) {
                    unread++;
                }
                const d = a.date || 0;
                if (d > newest) {
                    newest = d;
                }
            });
            stat.set(f.id, {unread: unread, newest: newest});
        });
        const of = (f) => stat.get(f.id) || {unread: 0, newest: 0};
        if (sort === "unread") {
            return (a, b) => of(b).unread - of(a).unread || nameCmp(a, b);
        }
        return (a, b) => of(b).newest - of(a).newest || nameCmp(a, b);
    }

    renderTree() {
        const ui = this.data.ui;
        // 视图与文件夹/订阅源共用同一套行渲染：内置视图只是 rule 固定的视图
        let html = "";
        (this.data.views || []).forEach((v) => {
            html += this.row("view", v.id, {
                symbol: v.icon || "iconInbox",
                label: this.viewName(v),
                more: true,
                badge: this.viewHasUnread(v),
            });
        });
        const q = String(ui.query || "").trim().toLowerCase();
        const unreadOnly = !!ui.treeUnreadOnly;
        const match = (feed) => (!q ||
            String(feed.title || "").toLowerCase().indexOf(q) >= 0 ||
            String(feed.url || "").toLowerCase().indexOf(q) >= 0) &&
            (!unreadOnly || this.hasUnread(feed));
        const cmp = this.treeFeedCmp();
        // 文件夹本身始终显示，只在展开时过滤其下的订阅源
        const feedsOf = (folderId) => this.data.feeds
            .filter((f) => !f.isLater && f.folderId === folderId && match(f))
            .sort(cmp);
        const realFeeds = this.data.feeds.filter((f) => !f.isLater);
        if (!realFeeds.length && !this.data.folders.length) {
            return html + this.emptyHtml(this.i18n.emptyFeeds);
        }
        this.data.folders.forEach((folder) => {
            const all = this.data.feeds.filter((f) => !f.isLater && f.folderId === folder.id);
            const feeds = feedsOf(folder.id);
            const open = !!ui.expanded[folder.id];
            const n = all.some((f) => this.hasUnread(f));
            html += this.row("folder", folder.id, {
                symbol: "iconFolder",
                label: folder.name,
                children: true,
                open: open,
                more: true,
                badge: n,
            });
            if (open) {
                feeds.forEach((f) => {
                    html += this.feedRow(f, 1);
                });
            }
        });
        // 根级订阅源：没有归属文件夹的（folderId 为空或指向已删除的文件夹）
        realFeeds
            .filter((f) => (!f.folderId || !this.folderById(f.folderId)) && match(f))
            .sort(cmp)
            .forEach((f) => {
                html += this.feedRow(f, 0);
            });
        // 有搜索词或「只看未读」时完全没命中，给一条空态提示（文件夹与内置视图保持显示）
        if ((q || unreadOnly) && !realFeeds.some(match)) {
            html += this.emptyHtml(this.i18n.emptyFeeds);
        }
        return html;
    }
    articlesFor() {
        const ui = this.data.ui;
        const key = ui.activeKind + "|" + ui.activeId;
        if (!this.articleIndexDirty && this.aggCache && this.aggCache.key === key) {
            return this.aggCache.list;
        }
        const list = this.computeArticlesFor();
        this.aggCache = {key: key, list: list};
        return list;
    }

    computeArticlesFor() {
        const ui = this.data.ui;
        const collect = (feeds) => {
            const all = [];
            feeds.forEach((f) => {
                (f.articles || []).forEach((a) => all.push({a: a, feed: f}));
            });
            return all.sort((x, y) => (y.a.date || 0) - (x.a.date || 0));
        };
        if (ui.activeKind === "view") {
            const v = this.viewById(ui.activeId);
            const rule = v && v.rule ? v.rule : {type: "all"};
            // 稍后读仍是独立的伪源，只是对外表现成内置视图
            if (rule.type === "later") {
                const later = this.feedById(LATER_ID);
                return later ? collect([later]) : [];
            }
            let list = collect(this.data.feeds);
            if (rule.type === "starred") {
                list = list.filter((x) => x.a.starred);
            } else if (rule.type === "custom") {
                list = this.applyFilterRules(list, rule);
            }
            return list;
        }
        if (ui.activeKind === "folder") {
            return collect(this.data.feeds.filter((f) => f.folderId === ui.activeId));
        }
        const feed = this.feedById(ui.activeId);
        return feed ? collect([feed]) : [];
    }

    viewById(id) {
        return (this.data.views || []).find((v) => v.id === id) || null;
    }

    // 名称留空时回落到内置文案，这样切语言后未改名的内置视图仍会跟着翻译
    viewName(v) {
        if (!v) {
            return "";
        }
        if (v.name) {
            return v.name;
        }
        if (v.id === "all") {
            return this.i18n.filterAll;
        }
        if (v.id === "starred") {
            return this.i18n.filterStarred;
        }
        if (v.id === "later") {
            return this.i18n.readLater;
        }
        return this.i18n.viewUntitled;
    }

    // 自定义筛选：所有条件都是 AND，留空的条件不参与过滤
    allArticleItems() {
        const all = [];
        this.data.feeds.forEach((f) => {
            (f.articles || []).forEach((a) => all.push({a: a, feed: f}));
        });
        return all;
    }

    // 关键词支持两种写法：空格分隔 = 同时包含；| 分隔 = 任一；排除词命中则丢弃
    matchKeyword(text, keyword) {
        const groups = String(keyword || "").split("|").map((s) => s.trim()).filter(Boolean);
        if (!groups.length) {
            return true;
        }
        const hay = text.toLowerCase();
        return groups.some((group) => group.split(/\s+/).every((w) => w && hay.indexOf(w.toLowerCase()) >= 0));
    }

    applyFilterRules(list, f) {
        const kw = String(f.keyword || "").trim();
        const exclude = String(f.exclude || "").trim();
        const cutoff = Number(f.days) > 0 ? Date.now() - Number(f.days) * 86400000 : 0;
        return list.filter((x) => {
            const a = x.a;
            if (f.feedId && x.feed.id !== f.feedId) {
                return false;
            }
            if (f.read === "unread" && a.read) {
                return false;
            }
            if (f.read === "read" && !a.read) {
                return false;
            }
            if (f.star === "starred" && !a.starred) {
                return false;
            }
            if (f.star === "unstarred" && a.starred) {
                return false;
            }
            if (cutoff && (a.date || 0) < cutoff) {
                return false;
            }
            if (!kw && !exclude) {
                return true;
            }
            let text = ((a.title || "") + " " + (x.feed.title || "") + " " + (a.summary || ""));
            // 已抓取的正文也参与匹配（与搜索共用 plainCache，只算一次）
            const store = this.contents[x.feed.id];
            if (store && store[a.guid]) {
                const cacheKey = x.feed.id + " " + a.guid;
                let full = this.plainCache.get(cacheKey);
                if (full === undefined) {
                    full = plain(store[a.guid]).toLowerCase();
                    this.plainCache.set(cacheKey, full);
                    if (this.plainCache.size > 2000) {
                        this.plainCache.delete(this.plainCache.keys().next().value);
                    }
                }
                text = text + " " + full;
            }
            const hay = text.toLowerCase();
            if (exclude && hay.indexOf(exclude.toLowerCase()) >= 0) {
                return false;
            }
            return this.matchKeyword(hay, kw);
        });
    }

    // 视图是否有未读（给树视图的圆点用）
    viewHasUnread(v) {
        const rule = v && v.rule ? v.rule : {type: "all"};
        if (rule.type === "all") {
            return this.data.feeds.some((f) => this.hasUnread(f));
        }
        if (rule.type === "starred") {
            return this.data.feeds.some((f) => (f.articles || []).some((a) => a.starred));
        }
        if (rule.type === "later") {
            const later = this.feedById(LATER_ID);
            return !!later && this.hasUnread(later);
        }
        try {
            return this.applyFilterRules(this.allArticleItems(), rule).some((x) => !x.a.read);
        } catch (e) {
            return false;
        }
    }

    // 新建 / 编辑视图：内置视图只开放名称与图标，自定义视图还能改规则
    editViewDialog(id) {
        const exist = id ? this.viewById(id) : null;
        const system = !!(exist && exist.system);
        const rule = exist && exist.rule ? exist.rule : {type: "custom"};
        const feedOptions = [{value: "", label: this.i18n.filterAllFeeds}].concat(
            this.data.feeds.filter((f) => !f.isLater).map((f) => ({value: f.id, label: f.title || f.url}))
        );
        const fields = [
            {name: "name", label: this.i18n.filterName, value: exist ? this.viewName(exist) : "", placeholder: this.i18n.filterNamePlaceholder},
            {name: "icon", label: this.i18n.viewIcon, type: "icon", value: (exist && exist.icon) || "iconFocus"},
        ];
        if (!system) {
            fields.push(
                {name: "keyword", label: this.i18n.filterKeyword, hint: this.i18n.filterKeywordHint, value: rule.keyword != null ? rule.keyword : String(this.data.ui.query || "").trim()},
                {name: "exclude", label: this.i18n.filterExclude, hint: this.i18n.filterExcludeHint, value: rule.exclude || ""},
                {name: "feedId", label: this.i18n.filterFeed, type: "select", options: feedOptions, value: rule.feedId || ""},
                {
                    name: "read", label: this.i18n.filterRead, type: "select", value: rule.read || "all",
                    options: [
                        {value: "all", label: this.i18n.filterAny},
                        {value: "unread", label: this.i18n.filterOnlyUnread},
                        {value: "read", label: this.i18n.filterOnlyRead},
                    ],
                },
                {
                    name: "star", label: this.i18n.filterStar, type: "select", value: rule.star || "all",
                    options: [
                        {value: "all", label: this.i18n.filterAny},
                        {value: "starred", label: this.i18n.filterOnlyStarred},
                        {value: "unstarred", label: this.i18n.filterOnlyUnstarred},
                    ],
                },
                {name: "days", label: this.i18n.filterDays, hint: this.i18n.filterDaysHint, type: "number", value: String(rule.days || 0)},
            );
        }
        this.showDialog({
            title: exist ? this.i18n.viewEdit : this.i18n.viewNew,
            fields: fields,
            onOk: (v) => {
                const name = String(v.name || "").trim();
                if (!name) {
                    showMessage(this.i18n.filterNeedName);
                    return false;
                }
                const next = {name: name, icon: v.icon || "iconFocus"};
                if (!system) {
                    next.rule = {
                        type: "custom",
                        keyword: String(v.keyword || "").trim(),
                        exclude: String(v.exclude || "").trim(),
                        feedId: v.feedId || "",
                        read: v.read || "all",
                        star: v.star || "all",
                        days: Math.max(0, parseInt(v.days, 10) || 0),
                    };
                }
                if (exist) {
                    Object.assign(exist, next);
                } else {
                    next.id = uid();
                    next.system = false;
                    this.data.views = this.data.views || [];
                    this.data.views.push(next);
                }
                // 规则变了，聚合缓存必须作废，否则列表还是旧的
                this.aggCache = null;
                this.articleIndexDirty = true;
                const saved = exist || this.data.views[this.data.views.length - 1];
                if (saved && saved.rule && saved.rule.type === "custom") {
                    const count = this.applyFilterRules(this.allArticleItems(), saved.rule).length;
                    showMessage(this.i18n.filterSavedCount.replace("{n}", String(count)));
                }
                this.save();
                this.render();
            },
        });
    }

    async removeView(id) {
        const v = this.viewById(id);
        if (!v || v.system) {
            return;
        }
        const ok = await this.ask(this.i18n.filterRemoveConfirm.replace("{n}", this.viewName(v)));
        if (!ok) {
            return;
        }
        this.data.views = (this.data.views || []).filter((x) => x.id !== id);
        this.aggCache = null;
        this.articleIndexDirty = true;
        if (this.data.ui.activeKind === "view" && this.data.ui.activeId === id) {
            this.data.ui.view = "tree";
            this.data.ui.activeKind = "view";
            this.data.ui.activeId = "all";
        }
        this.save();
        this.render();
    }

    filteredItems(includeRead) {
        const base = this.articlesFor();
        const readFilter = includeRead ? "all" : (this.readFilter || "all");
        const q = String(this.data.ui.query || "").trim().toLowerCase();
        if (!q) {
            // 无搜索词时结果只取决于当前聚合列表与已读筛选，命中缓存可省掉每次滚动重算。
            const cached = this.filterCache;
            if (cached && cached.base === base && cached.key === readFilter) {
                return cached.list;
            }
            const list = readFilter === "unread" ? base.filter((x) => !x.a.read) : base;
            this.filterCache = {base: base, key: readFilter, list: list};
            return list;
        }
        const items = readFilter === "unread" ? base.filter((x) => !x.a.read) : base;
        return items.filter((x) => {
            const hay = ((x.a.title || "") + " " + (x.feed.title || "") + " " + (x.a.summary || "")).toLowerCase();
            if (hay.indexOf(q) >= 0) {
                return true;
            }
            const store = this.contents[x.feed.id];
            if (store && store[x.a.guid]) {
                // 正文转纯文本开销大，缓存后重复搜索不再重算。
                const cacheKey = x.feed.id + " " + x.a.guid;
                let text = this.plainCache.get(cacheKey);
                if (text === undefined) {
                    text = plain(store[x.a.guid]).toLowerCase();
                    this.plainCache.set(cacheKey, text);
                    if (this.plainCache.size > 2000) {
                        this.plainCache.delete(this.plainCache.keys().next().value);
                    }
                }
                return text.indexOf(q) >= 0;
            }
            return false;
        });
    }

    dateBucket(ts) {
        if (!ts) {
            return "earlier";
        }
        // 时间边界缓存 30 秒：列表逐行调用时不再每行构造 Date 对象
        let b = this.bucketBounds;
        const at = Date.now();
        if (!b || at - b.at > 30000) {
            const now = new Date();
            b = {
                at: at,
                today: new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime(),
                month: new Date(now.getFullYear(), now.getMonth(), 1).getTime(),
                year: new Date(now.getFullYear(), 0, 1).getTime(),
            };
            this.bucketBounds = b;
        }
        if (ts >= b.today) {
            return "today";
        }
        if (ts >= b.today - 86400000) {
            return "yesterday";
        }
        if (ts >= b.today - 6 * 86400000) {
            return "week";
        }
        // 本月 / 今年 / 更早：按自然月、自然年切分
        if (ts >= b.month) {
            return "month";
        }
        if (ts >= b.year) {
            return "year";
        }
        return "earlier";
    }

    bucketLabel(bucket) {
        if (bucket === "today") {
            return this.i18n.groupToday;
        }
        if (bucket === "yesterday") {
            return this.i18n.groupYesterday;
        }
        if (bucket === "week") {
            return this.i18n.groupWeek;
        }
        if (bucket === "month") {
            return this.i18n.groupMonth;
        }
        if (bucket === "year") {
            return this.i18n.groupYear;
        }
        return this.i18n.groupEarlier;
    }

    groupHeader(bucket) {
        // 纯原生列表行：左侧内边距与文章行一样由 .b3-list-item 提供，不需要额外占位
        return '<li class="b3-list-item rss-group" role="heading" aria-level="2">' +
            (this.selectMode ? GRAPHIC_CELL : "") +
            '<span class="b3-list-item__text">' + esc(this.bucketLabel(bucket)) + "</span></li>";
    }

    articleRow(x) {
        const a = x.a;
        // 单订阅源视图里来源名是重复信息，只保留多来源视图的来源列。
        const activeView = this.data.ui.activeKind === "view" ? this.viewById(this.data.ui.activeId) : null;
        const singleSource = this.data.ui.activeKind === "feed" ||
            !!(activeView && activeView.rule && activeView.rule.type === "later");
        const showFeed = !singleSource;
        const feedName = x.feed.title || "";
        const selectMode = !!this.selectMode;
        const picked = selectMode && this.selected.has(a.id);
        // 订阅源名称可点击：直接进入该订阅源的文章列表
        const meta = showFeed
            ? '<span class="rss-meta__feed" data-act="open-feed" data-id="' + esc(x.feed.id) +
              '" role="link" title="' + esc(feedName) + '">' + esc(feedName) + "</span>"
            : "";
        // 普通状态不显示图标：所有文章共用同一个文件图标，不携带任何信息，只占宽度。
        const graphic = selectMode
            ? '<span class="b3-list-item__graphic rss-check"><svg><use xlink:href="#' +
              (picked ? "iconCheck" : "iconUncheck") + '"></use></svg></span>'
            : "";
        // 桌面端「更多」由原生 hover 显隐；触屏的常显规则见 index.css 的 hover:none 分支
        let html = '<li class="b3-list-item rss-article' + (a.read ? " rss-read" : " rss-unread") +
            (picked ? " is-selected" : "") +
            '" data-act="' + (selectMode ? "pick" : "article") + '" data-id="' + esc(a.id) + '">' +
            graphic +
            '<span class="b3-list-item__text">' + esc(a.title) + "</span>" +
            (meta ? '<span class="b3-list-item__meta rss-meta">' + meta + "</span>" : "");
        if (!selectMode) {
            html += '<span class="b3-list-item__action rss-eye" data-act="preview" data-id="' + esc(a.id) +
                '" aria-label="' + esc(this.i18n.preview) + '"><svg><use xlink:href="#iconEye"></use></svg></span>';
            html += '<span class="b3-list-item__action rss-more" data-act="article-more" data-id="' + esc(a.id) +
                '"><svg><use xlink:href="#iconMore"></use></svg></span>';
        }
        return html + "</li>";
    }

    // 摘要视图：标题 + 两行摘要 + 来源/时间，纯文字不带缩略图
    articleSummaryRow(x) {
        const a = x.a;
        const activeView = this.data.ui.activeKind === "view" ? this.viewById(this.data.ui.activeId) : null;
        const singleSource = this.data.ui.activeKind === "feed" ||
            !!(activeView && activeView.rule && activeView.rule.type === "later");
        const feedName = x.feed.title || "";
        const selectMode = !!this.selectMode;
        const picked = selectMode && this.selected.has(a.id);
        const graphic = selectMode
            ? '<span class="b3-list-item__graphic rss-check"><svg><use xlink:href="#' +
              (picked ? "iconCheck" : "iconUncheck") + '"></use></svg></span>'
            : "";
        const metaParts = [];
        if (!singleSource && feedName) {
            metaParts.push('<span class="rss-meta__feed" data-act="open-feed" data-id="' + esc(x.feed.id) +
                '" role="link" title="' + esc(feedName) + '">' + esc(feedName) + "</span>");
        }
        if (a.date) {
            metaParts.push(esc(new Date(a.date).toLocaleDateString()));
        }
        // 摘要为空时从内存正文里取前 200 字兜底，正文未加载则保持空（不触发异步抓取）
        let summary = plain(a.summary || "");
        if (!summary) {
            const store = this.contents[x.feed.id];
            const raw = store && store[a.guid];
            if (raw) {
                summary = plain(raw).slice(0, 200);
            }
        }
        let html = '<li class="b3-list-item rss-article rss-article--summary' + (a.read ? " rss-read" : " rss-unread") +
            (picked ? " is-selected" : "") +
            '" data-act="' + (selectMode ? "pick" : "article") + '" data-id="' + esc(a.id) + '">' +
            graphic +
            '<span class="b3-list-item__text">' +
            '<span class="rss-summary__title">' + esc(a.title) + "</span>" +
            (summary ? '<span class="rss-summary__text">' + esc(summary) + "</span>" : "") +
            (metaParts.length ? '<span class="rss-summary__meta">' + metaParts.join(" · ") + "</span>" : "") +
            "</span>";
        if (!selectMode) {
            html += '<span class="b3-list-item__action rss-eye" data-act="preview" data-id="' + esc(a.id) +
                '" aria-label="' + esc(this.i18n.preview) + '"><svg><use xlink:href="#iconEye"></use></svg></span>';
            html += '<span class="b3-list-item__action rss-more" data-act="article-more" data-id="' + esc(a.id) +
                '"><svg><use xlink:href="#iconMore"></use></svg></span>';
        }
        return html + "</li>";
    }

    // 全文视图（Google Reader Expanded）：每篇直接展开正文，滚动即阅读。
    // 正文渲染完全复用预览的 previewBody；正文分片是异步加载的，先在内存里取，
    // 取不到就渲染占位，渲染完再异步补齐，正文到了只替换那一个块的 DOM。
    articleExpandedRow(x) {
        const a = x.a;
        const feed = x.feed;
        const selectMode = !!this.selectMode;
        const picked = selectMode && this.selected.has(a.id);
        const graphic = selectMode
            ? '<span class="b3-list-item__graphic rss-check"><svg><use xlink:href="#' +
              (picked ? "iconCheck" : "iconUncheck") + '"></use></svg></span>'
            : "";
        const bodyHtml = this.expandedBodyHtml(x);
        let html = '<li class="b3-list-item rss-article rss-article--expanded' + (a.read ? " rss-read" : " rss-unread") +
            (picked ? " is-selected" : "") +
            '" data-id="' + esc(a.id) + '">' +
            graphic +
            '<div class="rss-expanded">' +
            '<div class="rss-expanded__head" data-act="' + (selectMode ? "pick" : "open-original") + '" data-id="' + esc(a.id) +
            (selectMode ? "" : '" title="' + esc(this.i18n.openOriginal)) + '">' +
            '<span class="rss-expanded__title">' + esc(a.title) + "</span>" +
            '<span class="rss-expanded__meta">' +
            (feed.title ? '<span class="rss-meta__feed" data-act="open-feed" data-id="' + esc(feed.id) + '">' +
                esc(feed.title) + "</span> · " : "") +
            esc(a.date ? new Date(a.date).toLocaleString() : "") +
            "</span>" +
            "</div>" +
            bodyHtml +
            "</div>";
        if (!selectMode) {
            html += '<span class="b3-list-item__action rss-more" data-act="article-more" data-id="' + esc(a.id) +
                '"><svg><use xlink:href="#iconMore"></use></svg></span>';
        }
        return html + "</li>";
    }

    // 全文视图的单篇正文：优先用内存里已有的分片，没有再渲染占位等待异步补齐
    expandedBodyHtml(x) {
        const feed = x.feed;
        const article = x.a;
        const store = this.contents[feed.id];
        const raw = (store && store[article.guid]) || "";
        if (raw) {
            return this.previewBody(x);
        }
        return '<div class="rss-expanded__loading" data-guid="' + esc(article.guid) + '">' +
            esc(this.i18n.previewNoContent) + "</div>";
    }

    // 全文视图渲染后调用：把还没加载正文的分片异步拉进来，到了就替换占位块
    async fillExpandedBodies() {
        const body = this.dockEl && this.dockEl.querySelector(".rss-body");
        if (!body || this.data.ui.view !== "list" || this.currentViewMode() !== "expanded") {
            return;
        }
        const items = this.filteredItems().slice(0, this.visibleCount || 0);
        const pending = [];
        items.forEach((x) => {
            const store = this.contents[x.feed.id];
            if (store && store[x.a.guid]) {
                return;
            }
            if (body.querySelector('.rss-expanded__loading[data-guid="' + String(x.a.guid).replace(/["\\]/g, "\\$&") + '"]')) {
                pending.push(x);
            }
        });
        // 控制并发，避免一次拉太多分片
        await mapLimit(pending, 3, (x) => this.ensureContentFor(x.feed, x.a)
            .then(() => {
                if (this.disposed || !this.dockEl) {
                    return;
                }
                const el = this.dockEl.querySelector('.rss-expanded__loading[data-guid="' +
                    String(x.a.guid).replace(/["\\]/g, "\\$&") + '"]');
                if (el && this.currentViewMode() === "expanded") {
                    const wrapper = document.createElement("div");
                    wrapper.innerHTML = this.previewBody(x);
                    const node = wrapper.firstElementChild;
                    if (node) {
                        el.replaceWith(node);
                    }
                }
            }).catch(() => undefined));
    }

    articleRowFor(x) {
        const mode = this.currentViewMode();
        if (mode === "summary") {
            return this.articleSummaryRow(x);
        }
        if (mode === "expanded") {
            return this.articleExpandedRow(x);
        }
        return this.articleRow(x);
    }

    listHtml(items, start, end) {
        let html = "";
        let last = start > 0 && items[start - 1] ? this.dateBucket(items[start - 1].a.date) : "";
        for (let i = start; i < end; i++) {
            const bucket = this.dateBucket(items[i].a.date);
            if (bucket !== last) {
                html += this.groupHeader(bucket);
                last = bucket;
            }
            html += this.articleRowFor(items[i]);
        }
        return html;
    }

    renderList() {
        const items = this.filteredItems();
        if (!items.length) {
            return this.emptyHtml(this.emptyText());
        }
        // 首屏条数随视图密度：compact 40 / summary 20 / expanded 5
        const pageSize = this.pageSizeFor(this.currentViewMode());
        if (!this.visibleCount || this.visibleCount < pageSize) {
            this.visibleCount = pageSize;
        }
        return this.listHtml(items, 0, Math.min(items.length, this.visibleCount));
    }

    emptyText() {
        if (String(this.data.ui.query || "").trim()) {
            return this.i18n.emptySearch;
        }
        if ((this.readFilter || "all") !== "all") {
            return this.i18n.emptyFilter;
        }
        return this.i18n.emptyArticles;
    }

    // 空状态：图标 + 说明 + 一个能继续往下走的主操作
    emptyHtml(text) {
        let action = "";
        const searching = !!String(this.data.ui.query || "").trim();
        if (this.data.ui.view !== "discover" && !searching) {
            const noFeed = !this.data.feeds.some((f) => f.url);
            action = noFeed
                ? '<button class="b3-button b3-button--outline rss-empty__action" data-act="add-feed">' +
                  esc(this.i18n.addFeed) + "</button>"
                : '<button class="b3-button b3-button--outline rss-empty__action" data-act="refresh">' +
                  esc(this.i18n.refresh) + "</button>";
        }
        return '<li class="b3-list--empty rss-empty">' +
            '<svg class="rss-empty__icon"><use xlink:href="#iconInbox"></use></svg>' +
            '<div class="rss-empty__text">' + esc(text) + "</div>" + action + "</li>";
    }

    renderListBody() {
        const body = this.dockEl && this.dockEl.querySelector(".rss-body");
        if (!body) {
            return;
        }
        const items = this.filteredItems();
        body.innerHTML = items.length
            ? this.listHtml(items, 0, Math.min(items.length, this.visibleCount))
            : this.emptyHtml(this.emptyText());
        body.scrollTop = 0;
        this.scrollMem.set(this.currentScrollKey(), 0);
        this.fillExpandedBodies();
    }

    loadMore() {
        const body = this.dockEl && this.dockEl.querySelector(".rss-body");
        if (!body || this.data.ui.view !== "list") {
            return;
        }
        const items = this.filteredItems();
        if (this.visibleCount >= items.length) {
            return;
        }
        const start = this.visibleCount;
        this.visibleCount = Math.min(items.length, start + this.pageSizeFor(this.currentViewMode()));
        body.insertAdjacentHTML("beforeend", this.listHtml(items, start, this.visibleCount));
        this.fillExpandedBodies();
    }

    bindScroll() {
        if (!this.dockEl || this.scrollBound) {
            return;
        }
        this.scrollBound = true;
        // 委托到 dock 根节点：.rss-body 每次 render 都会重建，挂在它上面等于每次重挂
        this.dockEl.addEventListener("scroll", (e) => {
            const body = e.target;
            if (!body || !body.classList || !body.classList.contains("rss-body")) {
                return;
            }
            if (this.data.ui.view !== "list") {
                return;
            }
            if (body.scrollTop + body.clientHeight >= body.scrollHeight - 240) {
                this.loadMore();
            }
        }, true);
    }
    onPanelClick(e) {
        try {
            this.handleClick(e);
        } catch (err) {
            showMessage("[rss-reader] " + ((err && err.message) || err));
        }
    }

    // 返回上一层（列表/发现 → 树视图）；工具栏的返回按钮与标题点击共用。
    goBack() {
        this.releasePreviewPin();
        this.preview = null;
        this.data.ui.view = "tree";
        this.data.ui.searchOpen = false;
        this.data.ui.query = "";
        this.selectMode = false;
        this.selected.clear();
        this.feedSelectMode = false;
        this.selectedFeeds.clear();
        this.save();
        this.render();
    }

    // ---------- 侧栏预览（不建档；预览也视为已读）----------
    async openPreview(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        // 换文章/关预览时停止未完成的翻译并清掉旧译文
        this.stopPreviewTranslation(this.dockEl && this.dockEl.querySelector(".rss-preview__content"));
        // 切换文章时，只保留当前预览源在内存里，其余源可被 LRU 卸载
        if (this.preview && this.preview.feedId && this.preview.feedId !== hit.feed.id) {
            this.contentsPinned.delete(this.preview.feedId);
        }
        // 进入预览前记住列表位置，关闭预览时才能回到原处。
        const listBody = this.dockEl && this.dockEl.querySelector(".rss-body");
        if (listBody) {
            this.rememberScroll(this.currentScrollKey(), listBody);
        }
        this.preview = {articleId: id, feedId: hit.feed.id};
        this.contentsPinned.add(hit.feed.id);
        // 预览即已读，同时记下最后访问时间
        hit.article.lastSeen = Date.now();
        hit.article.read = true;
        this.dirtyItems.add(hit.feed.id);
        this.save();
        try {
            // 只加载这篇正文所在的月份分片
            await this.ensureContentFor(hit.feed, hit.article);
        } catch (e) {
            // 读不到就按无正文处理
        }
        // 源开了「自动抓取全文」：打开预览时才补正文（每篇只抓一次）
        if (hit.feed.autoFullText && hit.article.link) {
            await this.ensureFullText(hit.feed, hit.article);
        }
        this.render();
    }

    releasePreviewPin() {
        if (this.preview && this.preview.feedId) {
            this.contentsPinned.delete(this.preview.feedId);
        }
    }

    closePreview() {
        this.releasePreviewPin();
        this.stopPreviewTranslation(this.dockEl && this.dockEl.querySelector(".rss-preview__content"));
        this.preview = null;
        this.render();
    }

    // 预览翻页用的序列：当前文章可能刚被标为已读、被「未读」筛选排除，
    // 找不到自己时退回不筛已读的全量序列，保证底部按钮和左右翻页始终可用。
    previewSequence() {
        const items = this.filteredItems();
        const id = this.preview && this.preview.articleId;
        if (id && !items.some((x) => x.a.id === id)) {
            return this.filteredItems(true);
        }
        return items;
    }

    // 点击翻页：按当前列表顺序切到上一篇 / 下一篇
    pagePreview(dir) {
        if (!this.preview) {
            return;
        }
        const items = this.previewSequence();
        const idx = items.findIndex((x) => x.a.id === this.preview.articleId);
        if (idx < 0) {
            return;
        }
        const next = items[idx + dir];
        if (!next) {
            showMessage(dir > 0 ? this.i18n.pageLast : this.i18n.pageFirst);
            return;
        }
        this.openPreview(next.a.id);
    }

    // 让面板自身拿到键盘焦点：方向键快捷键只在焦点位于侧栏面板内时响应。
    // 点在搜索框等可编辑元素上时不抢焦点（否则输入会被打断）。
    focusDock() {
        const el = this.dockEl;
        if (!el) {
            return;
        }
        try {
            el.focus({preventScroll: true});
        } catch (e) {
            try {
                el.focus();
            } catch (e2) {
                // ignore
            }
        }
    }

    // 预览页键盘翻页：↑↓ 上下翻一屏，←→ 上一篇 / 下一篇。
    // 监听绑定在 dock 元素上，只有焦点落在侧栏面板内时才会收到事件。
    onPreviewKey(e) {
        if (!this.preview) {
            return;
        }
        if (this.data.settings.previewKeys === false) {
            return;
        }
        // 带修饰键的组合键留给思源和系统
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) {
            return;
        }
        const key = e.key;
        if (key !== "ArrowUp" && key !== "ArrowDown" && key !== "ArrowLeft" && key !== "ArrowRight") {
            return;
        }
        // 输入框/可编辑区里的方向键属于文本编辑，不接管
        const target = e.target;
        if (target && (target.isContentEditable ||
            /^(INPUT|TEXTAREA|SELECT)$/.test(String(target.tagName || "")))) {
            return;
        }
        if (this.dockVisible === false) {
            return;
        }
        const box = this.dockEl && this.dockEl.querySelector(".rss-preview");
        if (!box) {
            return;
        }
        if (key === "ArrowUp" || key === "ArrowDown") {
            this.scrollPreview(box, key === "ArrowUp" ? -1 : 1);
            e.preventDefault();
            return;
        }
        // 左右：上一篇 / 下一篇
        e.preventDefault();
        this.pagePreview(key === "ArrowLeft" ? -1 : 1);
    }

    // 预览正文上下翻一屏：步长与「点击翻页」保持一致
    scrollPreview(box, dir) {
        if (!box) {
            return;
        }
        const step = Math.max(160, Math.round(box.clientHeight));
        box.scrollTop = dir < 0 ? box.scrollTop - step : box.scrollTop + step;
    }

    saveFromPreview(id) {
        this.releasePreviewPin();
        this.preview = null;
        this.openArticle(id);
    }

    openOriginalLink(id) {
        const hit = this.findArticle(id);
        if (!hit || !hit.article.link) {
            return;
        }
        // 打开原文视为已读，与预览行为一致
        if (!hit.article.read) {
            hit.article.read = true;
            hit.article.lastSeen = Date.now();
            this.dirtyItems.add(hit.feed.id);
            this.save();
            if (this.currentViewMode() === "expanded") {
                this.updateArticleRowState(id);
            }
        }
        try {
            window.open(hit.article.link);
        } catch (e) {
            showMessage(hit.article.link);
        }
    }

    async fetchPreviewContent(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        // 抓取期间在预览正文上盖一层思源原生的加载遮罩（fn__loading + b3-loading），
        // 不再用 toast 提示「正在抓取」；失败时仍弹 toast。
        const box = this.dockEl && this.dockEl.querySelector(".rss-preview");
        const mask = document.createElement("div");
        mask.className = "fn__loading";
        mask.innerHTML = '<span class="b3-loading"></span>';
        if (box && !box.querySelector(".fn__loading")) {
            box.appendChild(mask);
        }
        try {
            await this.fetchFullTextQuiet(hit.feed, hit.article);
            await this.save();
            this.render();
            if (!hit.article.hasContent) {
                showMessage(this.i18n.fetchFailed);
            }
        } finally {
            // render() 已重建面板时 mask 已不在文档里，remove 对游离节点是安全的
            mask.remove();
        }
    }

    // 轻量净化：删掉可执行/嵌入式节点，去掉全部 on* 属性，限制 href/src 协议
    sanitizeHtml(html) {
        const raw = String(html || "");
        if (!raw) {
            return "";
        }
        const dropTags = new Set(["script", "style", "iframe", "object", "embed", "form", "input",
            "button", "link", "meta", "base", "svg", "math", "template", "noscript", "frame", "frameset"]);
        let doc;
        try {
            doc = new DOMParser().parseFromString('<div id="rss-sanitize">' + raw + "</div>", "text/html");
        } catch (e) {
            return raw.replace(/<script[\s\S]*?<\/script>/gi, "");
        }
        const root = doc.getElementById("rss-sanitize");
        if (!root) {
            return "";
        }
        const allowedSrc = (value) => {
            const v = String(value || "").trim();
            if (/^(https?:)?\/\//i.test(v) || /^assets\//i.test(v) || /^data:image\//i.test(v)) {
                return v;
            }
            return "";
        };
        const allowedHref = (value) => {
            const v = String(value || "").trim();
            if (/^(https?:)?\/\//i.test(v) || /^mailto:/i.test(v) || /^#/.test(v)) {
                return v;
            }
            return "";
        };
        Array.prototype.forEach.call(root.querySelectorAll("*"), (el) => {
            const tag = el.tagName ? el.tagName.toLowerCase() : "";
            if (dropTags.has(tag)) {
                el.remove();
                return;
            }
            Array.prototype.slice.call(el.attributes).forEach((attr) => {
                const name = String(attr.name || "").toLowerCase();
                const value = attr.value;
                // 事件处理器：不分引号写法，全部删掉
                if (name.indexOf("on") === 0) {
                    el.removeAttribute(attr.name);
                    return;
                }
                if (name === "href") {
                    const safe = allowedHref(value);
                    if (!safe) {
                        el.removeAttribute(attr.name);
                    }
                    return;
                }
                if (name === "src" || name === "poster") {
                    if (!allowedSrc(value)) {
                        el.removeAttribute(attr.name);
                    }
                    return;
                }
                if (name === "srcset") {
                    el.removeAttribute(attr.name);
                    return;
                }
                // 页面自带的 style（缩进/字号/颜色/宽度）会与思源排版打架，直接去掉
                if (name === "style") {
                    el.removeAttribute(attr.name);
                }
            });
            if (tag === "a" && el.getAttribute("href")) {
                el.setAttribute("target", "_blank");
                el.setAttribute("rel", "noreferrer noopener");
            }
        });
        return root.innerHTML;
    }

    // 同一篇正文只净化一次（按长度命中缓存，内容变了会重算）
    sanitizedContent(feedId, guid, raw) {
        if (!this.sanitizeCache) {
            this.sanitizeCache = new Map();
        }
        const key = feedId + " " + guid;
        const hit = this.sanitizeCache.get(key);
        // 长度相同但内容可能不同，再用首尾片段确认，避免命中错误的旧 HTML
        if (hit && hit.len === raw.length && hit.head === raw.slice(0, 64) && hit.tail === raw.slice(-64)) {
            return hit.html;
        }
        const html = this.sanitizeHtml(raw);
        this.sanitizeCache.set(key, {
            len: raw.length,
            head: raw.slice(0, 64),
            tail: raw.slice(-64),
            html: html,
        });
        // 按插入序淘汰最旧的一条，防止无限增长
        if (this.sanitizeCache.size > 100) {
            this.sanitizeCache.delete(this.sanitizeCache.keys().next().value);
        }
        return html;
    }

    previewBody(hit) {
        const feed = hit.feed;
        const article = hit.article;
        const store = this.contents[feed.id];
        const raw = (store && store[article.guid]) || "";
        const html = raw ? this.sanitizedContent(feed.id, article.guid, raw) : "";
        const metaParts = [];
        if (feed.title) {
            metaParts.push(feed.title);
        }
        if (article.date) {
            metaParts.push(new Date(article.date).toLocaleDateString());
        }
        if (article.author) {
            metaParts.push(article.author);
        }
        let inner;
        if (html) {
            // 带上 .b3-typography：标题/段落/代码/表格沿用思源自己的阅读排版
            inner = '<div class="rss-preview__content b3-typography">' + html + "</div>";
        } else {
            const text = article.summary || article.excerpt || this.i18n.previewNoContent;
            inner = '<div class="rss-preview__content"><div class="rss-preview__empty">' + esc(text) + "</div>" +
                (article.link
                    ? '<button class="b3-button b3-button--outline rss-preview__fetch" data-act="preview-fetch" data-id="' +
                      esc(article.id) + '">' + esc(this.i18n.previewFetch) + "</button>"
                    : "") +
                "</div>";
        }
        return '<div class="rss-preview' + (this.data.settings.tapPage ? " rss-preview--tap" : "") + '">' +
            '<div class="rss-preview__meta">' + esc(metaParts.join(" · ")) + "</div>" +
            this.previewMedia(article) + inner + this.previewPager(article.id) + "</div>";
    }

    // 预览页的音视频播放：与保存到文档时同样的 enclosure / 站外 embed 逻辑
    previewMedia(article) {
        const parts = [];
        const audio = normalizeMediaUrl(article.audio);
        if (audio) {
            parts.push('<audio controls preload="none" src="' + esc(audio) + '"></audio>');
        }
        const video = normalizeMediaUrl(article.video);
        if (video) {
            parts.push('<video controls preload="none" playsinline src="' + esc(video) + '"></video>');
        }
        if (!video && this.data.settings.embedVideo !== false) {
            const embed = this.embedUrlFor(article.link);
            if (embed) {
                parts.push('<iframe src="' + esc(embed) + '" allowfullscreen loading="lazy"></iframe>');
            }
        }
        return parts.length ? '<div class="rss-preview__media">' + parts.join("") + "</div>" : "";
    }

    // 正文底部的上一篇/下一篇：与点击翻页互不影响
    previewPager(articleId) {
        const items = this.previewSequence();
        const idx = items.findIndex((x) => x.a.id === articleId);
        if (idx < 0) {
            return "";
        }
        const prev = idx > 0 ? items[idx - 1] : null;
        const next = idx < items.length - 1 ? items[idx + 1] : null;
        if (!prev && !next) {
            return "";
        }
        const item = (dir, hit, label) => {
            if (!hit) {
                return "";
            }
            // 只要一行文字按钮，不带文章标题，也不加分割线
            return '<button class="b3-button b3-button--text rss-pager__item' +
                (dir > 0 ? " rss-pager__item--next" : "") +
                '" data-act="' + (dir > 0 ? "page-next" : "page-prev") + '">' +
                esc(label) + "</button>";
        };
        return '<div class="rss-pager">' +
            item(-1, prev, this.i18n.pagePrev) + item(1, next, this.i18n.pageNext) + "</div>";
    }

    renderPreview() {
        const hit = this.findArticle(this.preview.articleId);
        if (!hit) {
            this.releasePreviewPin();
            this.preview = null;
            this.render();
            return;
        }
        const article = hit.article;
        const svg = (name) => '<svg><use xlink:href="#' + name + '"></use></svg>';
        const btn = (act, label, icon) => '<span class="block__icon block__icon--show ariaLabel" data-act="' + act +
            '" data-id="' + esc(article.id) + '" aria-label="' + esc(label) + '">' + svg(icon) + "</span>";
        const space = '<span class="fn__space"></span>';
        const prev = this.dockEl.querySelector(".rss-preview");
        // 滚动位置按文章分别记忆：把「刚离开的那篇」的高度存回它自己的键，
        // 新文章只恢复自己那一份（没来过就是顶部）。早前这里把旧 DOM 的高度
        // 直接写进新文章的键，切文章后新文章会停在中间位置。
        if (prev && this.previewRenderedId) {
            this.previewScrollMem.set(this.previewRenderedId, prev.scrollTop);
        }
        this.dockEl.innerHTML =
            '<div class="block__icons rss-icons">' +
            '<div class="block__logo rss-logo rss-preview-logo rss-logo--link" data-act="preview-close" role="button" tabindex="0"' +
            ' aria-label="' + esc(this.i18n.back) + '" title="' + esc(article.title || "") + '">' +
            '<span class="rss-logo__text">' + esc(article.title || "") + "</span></div>" +
            '<span class="fn__flex-1 fn__space"></span>' +
            btn("preview-close", this.i18n.back, "iconLeft") + space +
            btn("preview-save", article.docId ? this.i18n.previewOpenDoc : this.i18n.previewSave, "iconFile") + space +
            btn("preview-more", this.i18n.more, "iconMore") +
            "</div>" +
            this.previewBody(hit);
        const nextPreview = this.dockEl.querySelector(".rss-preview");
        this.previewRenderedId = article.id;
        const keptTop = this.previewScrollMem.get(article.id) || 0;
        if (nextPreview && keptTop > 0) {
            nextPreview.scrollTop = keptTop;
        }
        this.alignHeaderLeft();
        this.bindFeedIconFallback();
    }

    // 预览页的「更多」：抓取正文 / 打开原文 / 收藏 / 添加到稍后读 / 已读状态 / 删除
    showPreviewMenu(id, anchor, ev) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        const article = hit.article;
        const pos = this.menuPos(anchor, ev);
        // 顺序：浏览主路径 → 状态操作 → 预览工具 → 行为设置 → 危险操作
        const items = [];
        if (article.link) {
            items.push({icon: "iconLink", label: this.i18n.openOriginal, click: () => this.openOriginalLink(id)});
        }
        items.push({
            icon: article.read ? "iconUncheck" : "iconCheck",
            label: article.read ? this.i18n.markUnread : this.i18n.markRead,
            click: () => this.toggleRead(id),
        });
        items.push({
            icon: "iconStar",
            label: article.starred ? this.i18n.unstar : this.i18n.star,
            click: () => this.toggleStar(id),
        });
        if (hit.feed.id !== LATER_ID && article.link) {
            items.push({icon: "iconBookmark", label: this.i18n.addLater, click: () => this.addArticleToLater(id)});
        }
        items.push({
            icon: "iconLanguage",
            label: (this.translating || (this.dockEl && this.dockEl.querySelector(".rss-preview__content .rss-trans")))
                ? this.i18n.translateHide
                : this.i18n.translatePreview,
            click: () => this.togglePreviewTranslation(id),
        });
        items.push({icon: "iconRefresh", label: this.i18n.previewFetch, click: () => this.fetchPreviewContent(id)});
        items.push("-");
        // 点击翻页开关：开启后点正文左右两侧即可切上一篇/下一篇
        items.push({
            icon: this.data.settings.tapPage ? "iconCheck" : "iconSelect",
            label: this.data.settings.tapPage ? this.i18n.tapPageOff : this.i18n.tapPageOn,
            click: () => {
                this.data.settings.tapPage = !this.data.settings.tapPage;
                this.save();
                this.render();
            },
        });
        // 键盘翻页开关：焦点在侧栏面板内时 ↑↓ 翻页、←→ 上一篇/下一篇
        items.push({
            icon: this.data.settings.previewKeys === false ? "iconSelect" : "iconCheck",
            label: this.data.settings.previewKeys === false ? this.i18n.previewKeysOn : this.i18n.previewKeysOff,
            click: () => {
                this.data.settings.previewKeys = this.data.settings.previewKeys === false;
                this.save();
                this.render();
            },
        });
        items.push("-");
        items.push({icon: "iconTrashcan", label: this.i18n.remove, click: () => this.removeArticle(id)});
        this.showMenuAt(items, pos.x, pos.y);
    }

    // 预览正文里链接的右键/长按菜单：打开、复制、加入稍后读
    showPreviewLinkMenu(linkEl, ev) {
        const href = String(linkEl.getAttribute("href") || linkEl.getAttribute("data-href") || "");
        if (!/^https?:\/\//i.test(href)) {
            return;
        }
        const text = (linkEl.textContent || "").trim();
        const pos = this.menuPos(linkEl, ev);
        this.showMenuAt([
            {
                icon: "iconLink",
                label: this.i18n.openLink,
                click: () => {
                    try {
                        window.open(href);
                    } catch (e) {
                        showMessage(href);
                    }
                },
            },
            {icon: "iconCopy", label: this.i18n.copyLink, click: () => this.copyText(href)},
            {
                icon: "iconBookmark",
                label: this.i18n.addLater,
                click: () => {
                    this.addLaterByUrl(href, text && text !== href ? text : "").catch(() => undefined);
                },
            },
        ], pos.x, pos.y);
    }

    copyText(text) {
        const value = String(text || "");
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                navigator.clipboard.writeText(value).then(
                    () => showMessage(this.i18n.linkCopied),
                    () => showMessage(value)
                );
                return;
            }
        } catch (e) {
            // 回退到直接显示，方便手动复制
        }
        showMessage(value);
    }

    // ---------- 预览双语翻译 ----------
    async togglePreviewTranslation(id) {
        const box = this.dockEl && this.dockEl.querySelector(".rss-preview__content");
        if (!box) {
            return;
        }
        if (this.translating || box.querySelector(".rss-trans")) {
            // 再点一次：停止并移除译文，不保留显示
            this.stopPreviewTranslation(box);
            return;
        }
        await this.translatePreview(id, box);
    }

    stopPreviewTranslation(box) {
        this.translateRunId++;
        this.translating = false;
        (this.translateControllers || []).forEach((c) => {
            try {
                c.abort();
            } catch (e) {
                // ignore
            }
        });
        this.translateControllers = [];
        const root = box || (this.dockEl && this.dockEl.querySelector(".rss-preview__content"));
        if (root) {
            Array.prototype.forEach.call(root.querySelectorAll(".rss-trans"), (n) => n.remove());
        }
    }

    // 只翻「段落级」块：标题、段落、列表项、引用、图注、表格单元格；代码和媒体跳过
    collectTransBlocks(box) {
        const sel = "p, h1, h2, h3, h4, h5, h6, li, blockquote, figcaption, td, dd";
        const out = [];
        Array.prototype.forEach.call(box.querySelectorAll(sel), (el) => {
            if (el.closest("pre") || el.closest("code") || el.closest(".rss-trans")) {
                return;
            }
            if (el.querySelector("pre, code, audio, video, iframe, img")) {
                return;
            }
            const text = plain(el.textContent || "");
            if (text.length < 2 || text.length > 5000) {
                return;
            }
            out.push({el: el, text: text});
        });
        return out;
    }

    async translatePreview(id, box) {
        const engine = this.data.settings.translateEngine === "siyuan" ? "siyuan" : "microsoft";
        // 先移除旧译文，避免再次翻译时把译文混进原文块
        this.stopPreviewTranslation(box);
        const blocks = this.collectTransBlocks(box);
        if (!blocks.length) {
            showMessage(this.i18n.translateEmpty);
            return;
        }
        const runId = ++this.translateRunId;
        this.translating = true;
        showMessage(this.i18n.translating);
        try {
            const pending = [];
            blocks.forEach((b) => {
                const cached = this.transCache.get(engine + "|zh|" + b.text);
                if (cached) {
                    b.trans = cached;
                } else {
                    pending.push(b);
                }
            });
            if (pending.length) {
                const limit = engine === "microsoft" ? 3000 : 4000;
                const maxItems = engine === "microsoft" ? 10 : 12;
                const groups = [];
                let cur = [];
                let chars = 0;
                pending.forEach((b) => {
                    if (cur.length && (cur.length >= maxItems || chars + b.text.length > limit)) {
                        groups.push(cur);
                        cur = [];
                        chars = 0;
                    }
                    cur.push(b);
                    chars += b.text.length;
                });
                if (cur.length) {
                    groups.push(cur);
                }
                for (let i = 0; i < groups.length; i++) {
                    if (runId !== this.translateRunId || this.disposed) {
                        return;
                    }
                    const texts = groups[i].map((b) => b.text);
                    const outs = engine === "siyuan"
                        ? await this.translateBySiYuan(texts)
                        : await this.translateByMicrosoft(texts);
                    if (runId !== this.translateRunId) {
                        return;
                    }
                    groups[i].forEach((b, k) => {
                        const text = outs[k];
                        if (text && text.trim() && text.trim() !== b.text.trim()) {
                            b.trans = text;
                            this.transCache.set(engine + "|zh|" + b.text, text);
                            if (this.transCache.size > 2000) {
                                this.transCache.delete(this.transCache.keys().next().value);
                            }
                        }
                    });
                }
            }
            if (runId !== this.translateRunId || this.disposed) {
                return;
            }
            blocks.forEach((b) => {
                if (b.trans) {
                    this.applyTranslation(b.el, b.trans);
                }
            });
            this.translating = false;
            showMessage(this.i18n.translateDone);
        } catch (e) {
            if (runId !== this.translateRunId) {
                return;
            }
            this.translating = false;
            showMessage(this.i18n.translateFailed + ((e && e.message) || String(e)));
        }
    }

    applyTranslation(el, text) {
        const tag = el.tagName ? el.tagName.toUpperCase() : "";
        if (tag === "LI" || tag === "TD" || tag === "DD") {
            // 列表/表格/定义项内用块级 span，继承原文排版且不产生多余圆点或单元格
            const node = document.createElement("span");
            node.className = "rss-trans";
            node.textContent = text;
            el.appendChild(node);
            return;
        }
        // 其余块级元素克隆同标签节点，字体、行高、间距完全沿用原文样式，只改颜色
        const node = el.cloneNode(false);
        node.removeAttribute("id");
        node.classList.add("rss-trans");
        node.textContent = text;
        el.insertAdjacentElement("afterend", node);
    }

    // 微软免费翻译端点：支持数组批量，按顺序返回；文本仅在用户点击翻译时发送
    async translateByMicrosoft(texts) {
        const url = "https://edge.microsoft.com/translate/translatetext?from=&to=" +
            encodeURIComponent("zh-Hans") + "&isEnterpriseClient=false";
        const resp = await fetch(url, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(texts),
        });
        if (!resp.ok) {
            throw new Error("微软翻译 HTTP " + resp.status);
        }
        const data = await resp.json();
        if (!Array.isArray(data) || data.length !== texts.length) {
            throw new Error("微软翻译返回数量不匹配");
        }
        return data.map((item) => {
            const t = item && item.translations && item.translations[0] && item.translations[0].text;
            return t ? decodeEntities(t) : "";
        });
    }

    async translateBySiYuan(texts) {
        const controller = new AbortController();
        this.translateControllers.push(controller);
        const timer = setTimeout(() => {
            try {
                controller.abort();
            } catch (e) {
                // ignore
            }
        }, 60000);
        try {
            const prompt = "把下面的 JSON 字符串数组逐条翻译成简体中文，保持数组长度和顺序不变；" +
                "不要输出任何解释，只输出 JSON 数组本身（不要代码块标记）。\n" + JSON.stringify(texts);
            const headers = {"Content-Type": "application/json"};
            const token = window.siyuan && window.siyuan.config && window.siyuan.config.api && window.siyuan.config.api.token;
            if (token) {
                headers["Authorization"] = "Token " + token;
            }
            const resp = await fetch("/api/ai/chatGPT", {
                method: "POST",
                headers: headers,
                body: JSON.stringify({msg: prompt}),
                signal: controller.signal,
            });
            if (!resp.ok) {
                throw new Error("思源 AI HTTP " + resp.status);
            }
            const json = await resp.json();
            if (!json || json.code !== 0 || typeof json.data !== "string") {
                throw new Error((json && json.msg) || "思源 AI 返回异常");
            }
            let raw = json.data.trim();
            const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
            if (fence) {
                raw = fence[1].trim();
            }
            const arr = JSON.parse(raw);
            if (!Array.isArray(arr) || arr.length !== texts.length) {
                throw new Error("思源 AI 返回数量不匹配");
            }
            return arr.map((x) => (typeof x === "string" ? x : ""));
        } finally {
            clearTimeout(timer);
            const i = this.translateControllers.indexOf(controller);
            if (i > -1) {
                this.translateControllers.splice(i, 1);
            }
        }
    }

    handleClick(e) {
        if (Date.now() < this.suppressClickUntil) {
            return;
        }
        // 点在面板里的非可编辑元素上时，把键盘焦点移进面板：
        // 方向键翻页只在焦点位于侧栏面板内时生效
        const clickTarget = e.target;
        if (clickTarget && !clickTarget.isContentEditable &&
            !/^(INPUT|TEXTAREA|SELECT)$/.test(String(clickTarget.tagName || ""))) {
            this.focusDock();
        }
        // 预览页「点击翻页」：左右两侧点击翻动当前文章的上一屏/下一屏，链接和按钮不受影响
        if (this.preview && this.data.settings.tapPage && e.target && e.target.closest) {
            const box = e.target.closest(".rss-preview");
            if (box && !e.target.closest("a, button, [data-act]")) {
                const rect = box.getBoundingClientRect();
                const ratio = (e.clientX - rect.left) / Math.max(1, rect.width);
                // 翻一整屏，直接跳，不做平滑滚动
                if (ratio < 0.32) {
                    this.scrollPreview(box, -1);
                } else if (ratio > 0.68) {
                    this.scrollPreview(box, 1);
                }
            }
        }
        const target = e.target.closest("[data-act]");
        if (!target) {
            return;
        }
        const act = target.getAttribute("data-act");
        const kind = target.getAttribute("data-kind");
        const id = target.getAttribute("data-id");
        if (act === "up") {
            this.goBack();
        } else if (act === "preview") {
            e.stopPropagation();
            this.openPreview(id);
        } else if (act === "open-original") {
            e.stopPropagation();
            this.openOriginalLink(id);
        } else if (act === "open-feed") {
            // 文章列表里的订阅源名称：点一下进入该订阅源
            e.stopPropagation();
            this.openNode("feed", id);
        } else if (act === "tree-unread") {
            this.data.ui.treeUnreadOnly = !this.data.ui.treeUnreadOnly;
            this.save();
            this.render();
        } else if (act === "page-prev") {
            this.pagePreview(-1);
        } else if (act === "page-next") {
            this.pagePreview(1);
        } else if (act === "preview-close") {
            this.closePreview();
        } else if (act === "preview-save") {
            this.saveFromPreview(id);
        } else if (act === "preview-more") {
            e.stopPropagation();
            this.showPreviewMenu(id, target, e);
        } else if (act === "preview-fetch") {
            this.fetchPreviewContent(id);
        } else if (act === "open") {
            this.openNode(kind, id);
        } else if (act === "toggle") {
            e.stopPropagation();
            this.toggleFolder(id);
        } else if (act === "more") {
            e.stopPropagation();
            this.showMoreMenu(kind, id, target, e);
        } else if (act === "feed-pick") {
            this.pickFeed(id);
        } else if (act === "feed-select-all") {
            this.selectAllFeeds();
        } else if (act === "feed-exit-select") {
            this.toggleFeedSelectMode();
        } else if (act === "readfilter-toggle") {
            this.toggleReadFilter();
        } else if (act === "discover") {
            this.openDiscover();
        } else if (act === "subscribe") {
            const url = target.getAttribute("data-url") || "";
            const title = target.getAttribute("data-title") || "";
            if (url) {
                this.subscribeBuiltin(url, title);
            }
        } else if (act === "pick") {
            this.pickArticle(id);
        } else if (act === "select-mode" || act === "exit-select") {
            this.toggleSelectMode();
        } else if (act === "select-all") {
            this.selectAllVisible();
        } else if (act === "batch-menu") {
            e.stopPropagation();
            this.showBatchMenu(target, e);
        } else if (act === "feed-batch-menu") {
            e.stopPropagation();
            this.showFeedBatchMenu(target, e);
        } else if (act === "article-more") {
            e.stopPropagation();
            this.showArticleMenu(id, target, e);
        } else if (act === "search") {
            this.data.ui.searchOpen = !this.data.ui.searchOpen;
            if (!this.data.ui.searchOpen) {
                this.data.ui.query = "";
            }
            // 刚打开时自动聚焦，关闭时不抢焦点（避免每滴重绘都弹键盘）
            this.pendingSearchFocus = !!this.data.ui.searchOpen;
            this.visibleCount = this.pageSizeFor(this.currentViewMode());
            this.render();
        } else if (act === "back") {
            this.goBack();
        } else if (act === "star") {
            e.stopPropagation();
            this.toggleStar(id);
        } else if (act === "article") {
            this.openArticle(id);
        } else if (act === "refresh") {
            if (this.refreshing) {
                this.cancelRefresh();
            } else {
                // 在某个订阅源/文件夹的列表里只刷它自己，首页刷全部
                this.refreshScoped(false);
            }
        } else if (act === "list-menu") {
            e.stopPropagation();
            this.showListMenu(target, e);
        } else if (act === "markall") {
            this.markAllRead();
        } else if (act === "settings") {
            try {
                this.openSetting();
            } catch (e) {
                showMessage(this.i18n.openSettings);
            }
        } else if (act === "menu") {
            // 原生菜单靠 document 冒泡阶段判断「点击外部」，
            // 不阻断冒泡的话同一次点击会立刻把刚弹出的菜单关掉
            e.stopPropagation();
            this.showMainMenu(target, e);
        } else if (act === "add-feed") {
            this.addFeedDialog();
        } else if (act === "add-folder") {
            this.addFolderDialog();
        }
    }

    setReadFilter(filter) {
        this.readFilter = filter || "all";
        this.data.ui.readFilter = this.readFilter;
        this.visibleCount = this.pageSizeFor(this.currentViewMode());
        this.save();
        this.render();
    }

    toggleReadFilter() {
        this.setReadFilter(this.readFilter === "unread" ? "all" : "unread");
    }

    toggleRead(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        hit.article.read = !hit.article.read;
        hit.article.lastSeen = Date.now();
        this.dirtyItems.add(hit.feed.id);
        this.save();
        // 预览页不重绘整篇；未读筛选下该行应消失，仍需整表刷新
        if (this.preview) {
            return;
        }
        if ((this.readFilter || "all") === "unread" || !this.updateArticleRowState(id)) {
            this.renderBody();
        }
    }

    // 就地更新一行的已读样式，避免整表重建造成闪烁和滚动跳动
    updateArticleRowState(id) {
        if (!this.dockEl) {
            return false;
        }
        const hit = this.findArticle(id);
        if (!hit) {
            return false;
        }
        let li = null;
        try {
            li = this.dockEl.querySelector('li.rss-article[data-id="' + String(id).replace(/["\\]/g, '\\$&') + '"]');
        } catch (e) {
            li = null;
        }
        if (!li) {
            return false;
        }
        li.classList.toggle("rss-read", !!hit.article.read);
        li.classList.toggle("rss-unread", !hit.article.read);
        return true;
    }

    loadReadability() {
        if (this.readabilityCtor !== undefined) {
            return Promise.resolve(this.readabilityCtor);
        }
        if (typeof window.Readability === "function") {
            this.readabilityCtor = window.Readability;
            return Promise.resolve(this.readabilityCtor);
        }
        return new Promise((resolve) => {
            const script = document.createElement("script");
            script.src = "/plugins/" + this.name + "/lib/readability.js";
            script.onload = () => {
                this.readabilityCtor = (typeof window.Readability === "function") ? window.Readability : null;
                resolve(this.readabilityCtor);
            };
            script.onerror = () => {
                this.readabilityCtor = null;
                resolve(null);
            };
            document.head.appendChild(script);
        });
    }

    cleanContentLinks(html) {
        let doc;
        try {
            doc = new DOMParser().parseFromString('<div id="rss-clean">' + String(html) + "</div>", "text/html");
        } catch (e) {
            return html;
        }
        const root = doc.getElementById("rss-clean");
        if (!root) {
            return html;
        }
        Array.prototype.forEach.call(root.querySelectorAll("a[href]"), (a) => {
            const href = a.getAttribute("href") || "";
            if (href.charAt(0) !== "#" && !/^javascript:/i.test(href)) {
                return;
            }
            const parent = a.parentNode;
            if (!parent) {
                return;
            }
            while (a.firstChild) {
                parent.insertBefore(a.firstChild, a);
            }
            parent.removeChild(a);
        });
        return root.innerHTML;
    }

    async extractReadable(html, baseUrl) {
        const ReadabilityCtor = await this.loadReadability();
        if (ReadabilityCtor) {
            try {
                const rawDoc = new DOMParser().parseFromString(String(html), "text/html");
                if (rawDoc && rawDoc.documentElement) {
                    try {
                        const base = rawDoc.createElement("base");
                        base.setAttribute("href", baseUrl || "");
                        (rawDoc.head || rawDoc.documentElement).prepend(base);
                    } catch (e) {
                        // ignore base failures
                    }
                    const parsed = new ReadabilityCtor(rawDoc, {charThreshold: 120}).parse();
                    if (parsed && parsed.content && plain(parsed.content).length > 80) {
                        return {
                            content: this.cleanContentLinks(parsed.content),
                            title: parsed.title || "",
                            byline: parsed.byline || "",
                            siteName: parsed.siteName || "",
                            excerpt: parsed.excerpt || "",
                        };
                    }
                }
            } catch (e) {
                // fall back to the built-in heuristic below
            }
        }
        let doc;
        try {
            doc = new DOMParser().parseFromString(String(html), "text/html");
        } catch (e) {
            return "";
        }
        if (!doc || !doc.body) {
            return "";
        }
        ["script", "style", "noscript", "iframe", "svg", "nav", "header", "footer", "aside",
            "form", "button", "input", "select", "textarea", "video", "audio"].forEach((tag) => {
            Array.prototype.forEach.call(doc.getElementsByTagName(tag), (el) => el.remove());
        });
        let best = doc.querySelector("article") || doc.querySelector("[role=main]") || doc.querySelector("main");
        if (!best) {
            let bestScore = 0;
            const candidates = doc.body.querySelectorAll("div,section");
            Array.prototype.forEach.call(candidates, (el) => {
                const text = (el.textContent || "").trim();
                if (text.length < 200) {
                    return;
                }
                const links = el.getElementsByTagName("a").length;
                const score = text.length - links * 40;
                if (score > bestScore) {
                    bestScore = score;
                    best = el;
                }
            });
        }
        if (!best) {
            best = doc.body;
        }
        [".share", ".comments", ".comment", ".related", ".sidebar", ".advert", ".ad", ".footer"].forEach((sel) => {
            Array.prototype.forEach.call(best.querySelectorAll(sel), (el) => el.remove());
        });
        Array.prototype.forEach.call(best.querySelectorAll("img[src]"), (img) => {
            img.setAttribute("src", resolveUrl(img.getAttribute("src"), baseUrl));
        });
        Array.prototype.forEach.call(best.querySelectorAll("a[href]"), (a) => {
            a.setAttribute("href", resolveUrl(a.getAttribute("href"), baseUrl));
        });
        return {
            content: this.cleanContentLinks(best.innerHTML || ""),
            title: "",
            byline: "",
            siteName: "",
            excerpt: "",
        };
    }

    async fetchArticleContent(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        const feed = hit.feed;
        const article = hit.article;
        if (!article.link) {
            showMessage(this.i18n.noContent);
            return;
        }
        showMessage(this.i18n.fetching);
        try {
            const res = await withRetry(() => proxyFetch(article.link, []), 2);
            if (res.status && (res.status < 200 || res.status >= 300)) {
                throw new Error("HTTP " + res.status);
            }
            const extracted = await this.extractReadable(res.body, article.link);
            const html = (extracted && extracted.content) || "";
            if (!html || plain(html).length < 80) {
                showMessage(this.i18n.noContent);
                return;
            }
            if (extracted) {
                article.author = extracted.byline || article.author || "";
                article.site = extracted.siteName || article.site || "";
                article.excerpt = extracted.excerpt || article.excerpt || "";
                if (!article.title && extracted.title) {
                    article.title = extracted.title;
                }
            }
            const store = await this.ensureContentFor(feed, article);
            const month = this.contentMonthOfArticle(article);
            store[article.guid] = html;
            this.contentMonthOf.get(feed.id).set(article.guid, month);
            this.markContentDirty(feed, month);
            this.plainCache.delete(feed.id + " " + article.guid);
            article.hasContent = true;
            article.bodyPruned = false;
            this.dirtyItems.add(feed.id);
            await this.save();
            this.render();
            showMessage(this.i18n.contentFetched);
            if (article.docId) {
                const ok = await this.ask(this.i18n.confirmUpdateDoc);
                if (ok) {
                    const updated = await this.updateDocContent(article.docId, feed, article);
                    showMessage(updated ? this.i18n.docUpdated : this.i18n.saveFailed);
                }
            }
        } catch (e) {
            showMessage(this.i18n.fetchFailed + this.errorText(e));
        }
    }

    // 行菜单入口：桌面右键 / 移动端长按，统一走 contextmenu
    showRowMenuAt(row, ev) {
        if (!row) {
            return;
        }
        const id = row.getAttribute("data-id") || "";
        if (!id) {
            return;
        }
        // 长按或右键后浏览器可能补发 click，避免顺带打开文章或展开文件夹
        this.suppressClickUntil = Date.now() + 400;
        if (row.classList.contains("rss-article")) {
            this.showArticleMenu(id, row, ev);
            return;
        }
        const kind = row.getAttribute("data-kind") || "";
        if (kind === "feed" || kind === "folder" || kind === "view") {
            this.showMoreMenu(kind, id, row, ev);
        }
    }

    toggleSelectMode() {
        this.selectMode = !this.selectMode;
        this.selected.clear();
        this.render();
    }

    pickArticle(id) {
        if (this.selected.has(id)) {
            this.selected.delete(id);
        } else {
            this.selected.add(id);
        }
        this.render();
    }

    toggleFeedSelectMode() {
        this.feedSelectMode = !this.feedSelectMode;
        this.selectedFeeds.clear();
        this.render();
    }

    pickFeed(id) {
        if (this.selectedFeeds.has(id)) {
            this.selectedFeeds.delete(id);
        } else {
            this.selectedFeeds.add(id);
        }
        this.render();
    }

    selectableFeeds() {
        return this.data.feeds.filter((f) => !f.isLater);
    }

    selectAllFeeds() {
        const list = this.selectableFeeds();
        const allSelected = list.length > 0 && list.every((f) => this.selectedFeeds.has(f.id));
        this.selectedFeeds.clear();
        if (!allSelected) {
            list.forEach((f) => this.selectedFeeds.add(f.id));
        }
        this.render();
    }

    selectedFeedList() {
        return Array.from(this.selectedFeeds).map((id) => this.feedById(id)).filter(Boolean);
    }

    async batchFeedRead(read) {
        const list = this.selectedFeedList();
        if (!list.length) {
            return;
        }
        // 选中态可能来自树视图，文章分片还没加载：先补齐再改状态，避免写盘覆盖历史
        await this.ensureFeedsLoaded(list);
        list.forEach((feed) => {
            (feed.articles || []).forEach((a) => {
                a.read = read;
            });
            this.dirtyItems.add(feed.id);
        });
        await this.save();
        this.render();
    }

    async batchFeedStar() {
        const list = this.selectedFeedList();
        if (!list.length) {
            return;
        }
        await this.ensureFeedsLoaded(list);
        list.forEach((feed) => {
            (feed.articles || []).forEach((a) => {
                a.starred = true;
            });
            this.dirtyItems.add(feed.id);
        });
        await this.save();
        this.render();
    }

    async batchFeedDelete() {
        const list = this.selectedFeedList();
        if (!list.length) {
            return;
        }
        const ok = await this.ask(this.i18n.confirmRemoveFeeds.replace("{n}", String(list.length)));
        if (!ok) {
            return;
        }
        const ids = new Set(list.map((f) => f.id));
        this.store.deletedUrls = this.store.deletedUrls || {};
        list.forEach((f) => {
            if (f.url) {
                this.store.deletedUrls[this.normalizeFeedUrl(f.url)] = Date.now();
            }
        });
        this.data.feeds = this.data.feeds.filter((f) => !ids.has(f.id));
        list.forEach((f) => {
            (Array.isArray(f.shards) ? f.shards : []).forEach((m) => this.queueRemove(itemsFile(f.id, m)));
            this.queueRemove(itemsFile(f.id));
            this.queueRemove(feedMetaFile(f.id));
            this.removeContentsFiles(f);
            delete this.contents[f.id];
            this.contentsMonths.delete(f.id);
            this.contentMonthOf.delete(f.id);
            this.contentTouch.delete(f.id);
            this.contentsPinned.delete(f.id);
        });
        const ui = this.data.ui;
        if (ids.has(ui.activeId)) {
            ui.view = "tree";
            ui.activeKind = "view";
            ui.activeId = "all";
        }
        this.selectedFeeds.clear();
        this.feedSelectMode = false;
        await this.save();
        this.render();
    }

    selectAllVisible() {
        const items = this.filteredItems();
        const allSelected = items.length > 0 && items.every((x) => this.selected.has(x.a.id));
        this.selected.clear();
        if (!allSelected) {
            items.forEach((x) => this.selected.add(x.a.id));
        }
        this.render();
    }

    async batchSetRead(read) {
        const ids = Array.from(this.selected);
        if (!ids.length) {
            return;
        }
        ids.forEach((id) => {
            const hit = this.findArticle(id);
            if (hit) {
                hit.article.read = read;
                hit.article.lastSeen = Date.now();
                this.dirtyItems.add(hit.feed.id);
            }
        });
        await this.save();
        this.render();
    }

    async batchStar() {
        const ids = Array.from(this.selected);
        if (!ids.length) {
            return;
        }
        ids.forEach((id) => {
            const hit = this.findArticle(id);
            if (hit) {
                hit.article.starred = true;
                this.dirtyItems.add(hit.feed.id);
            }
        });
        await this.save();
        this.render();
    }

    async batchDelete() {
        const ids = Array.from(this.selected);
        if (!ids.length) {
            return;
        }
        const ok = await this.ask(this.i18n.confirmRemoveArticle);
        if (!ok) {
            return;
        }
        const touched = new Set();
        for (let i = 0; i < ids.length; i++) {
            const hit = this.findArticle(ids[i]);
            if (!hit) {
                continue;
            }
            hit.feed.articles = (hit.feed.articles || []).filter((a) => a.id !== ids[i]);
            // 只加载这篇所在的月份，删掉正文并标脏该月分片
            const month = this.contentMonthOfArticle(hit.article);
            const store = await this.ensureContentFor(hit.feed, hit.article);
            if (store && store[hit.article.guid]) {
                delete store[hit.article.guid];
                const monthOf = this.contentMonthOf.get(hit.feed.id);
                if (monthOf) {
                    monthOf.delete(hit.article.guid);
                }
                this.markContentDirty(hit.feed, month);
            }
            this.plainCache.delete(hit.feed.id + " " + hit.article.guid);
            this.dirtyItems.add(hit.feed.id);
            touched.add(hit.feed.id);
        }
        this.articleIndexDirty = true;
        this.selected.clear();
        await this.save();
        this.render();
    }

    async removeArticle(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        const ok = await this.ask(this.i18n.confirmRemoveArticle);
        if (!ok) {
            return;
        }
        const feed = hit.feed;
        const article = hit.article;
        feed.articles = (feed.articles || []).filter((a) => a.id !== id);
        // 只加载这篇所在的月份，删掉正文并标脏该月分片
        const month = this.contentMonthOfArticle(article);
        const store = await this.ensureContentFor(feed, article);
        if (store && store[article.guid]) {
            delete store[article.guid];
            const monthOf = this.contentMonthOf.get(feed.id);
            if (monthOf) {
                monthOf.delete(article.guid);
            }
            this.markContentDirty(feed, month);
        }
        this.plainCache.delete(feed.id + " " + article.guid);
        this.articleIndexDirty = true;
        this.dirtyItems.add(feed.id);
        await this.save();
        if (this.rendered && !this.disposed) {
            this.render();
        }
    }

    // 把 RSS 文章复制一份到稍后读：正文已抓到的直接复用，不再重复请求
    async addArticleToLater(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        const feed = hit.feed;
        const article = hit.article;
        if (feed.id === LATER_ID) {
            showMessage(this.i18n.laterExists);
            return;
        }
        const href = this.normalizeLaterUrl(article.link);
        if (!href) {
            showMessage(this.i18n.invalidUrl);
            return;
        }
        const later = this.ensureLaterFeed();
        if ((later.articles || []).some((a) => a.guid === href)) {
            showMessage(this.i18n.laterExists);
            return;
        }
        const srcStore = await this.ensureContentFor(feed, article);
        const html = srcStore[article.guid] || "";
        later.articles.unshift({
            id: uid(),
            guid: href,
            title: article.title || href,
            link: href,
            date: Date.now(),
            summary: article.summary || article.excerpt || "",
            read: false,
            starred: false,
            docId: "",
            hasContent: !!html,
            author: article.author || "",
            site: article.site || "",
            excerpt: article.excerpt || "",
            image: article.image || "",
            sourceId: article.sourceId || "",
            audio: article.audio || "",
            audioType: article.audioType || "",
            video: article.video || "",
            videoType: article.videoType || "",
        });
        if (html) {
            const laterStore = await this.ensureContentFor(later, later.articles[0]);
            const month = this.contentMonthOfArticle(later.articles[0]);
            laterStore[href] = html;
            this.contentMonthOf.get(later.id).set(href, month);
            this.markContentDirty(later, month);
        }
        this.dirtyItems.add(LATER_ID);
        await this.save();
        this.render();
        showMessage(this.i18n.laterAdded);
    }

    showArticleMenu(id, anchor, ev) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        const article = hit.article;
        const pos = this.menuPos(anchor, ev);
        // 顺序：浏览主路径 → 状态操作 → 修复操作 → 危险操作
        const items = [];
        if (article.link) {
            items.push({
                icon: "iconLink",
                label: this.i18n.openOriginal,
                click: () => {
                    try {
                        window.open(article.link);
                    } catch (e) {
                        showMessage(article.link);
                    }
                },
            });
        }
        items.push({
            icon: article.read ? "iconUncheck" : "iconCheck",
            label: article.read ? this.i18n.markUnread : this.i18n.markRead,
            click: () => this.toggleRead(id),
        });
        items.push({
            icon: "iconStar",
            label: article.starred ? this.i18n.unstar : this.i18n.star,
            click: () => this.toggleStar(id),
        });
        if (hit.feed.id !== LATER_ID && article.link) {
            items.push({icon: "iconBookmark", label: this.i18n.addLater, click: () => this.addArticleToLater(id)});
        }
        items.push({icon: "iconRefresh", label: this.i18n.fetchContent, click: () => this.fetchArticleContent(id)});
        items.push("-");
        items.push({icon: "iconTrashcan", label: this.i18n.remove, click: () => this.removeArticle(id)});
        this.showMenuAt(items, pos.x, pos.y);
    }

    toggleFolder(id) {
        this.data.ui.expanded[id] = !this.data.ui.expanded[id];
        this.save();
        this.render();
    }

    async didaRequest(path, method, payload) {
        const token = (this.data.settings.didaToken || "").trim();
        if (!token) {
            const err = new Error("token");
            err.kind = "didaToken";
            throw err;
        }
        const res = await apiPost("/api/network/forwardProxy", {
            url: "https://api.dida365.com" + path,
            method: method,
            timeout: 20000,
            contentType: "application/json",
            headers: [{Authorization: "Bearer " + token}],
            payload: payload ? JSON.stringify(payload) : "",
            payloadEncoding: "text",
            responseEncoding: "text",
        });
        if (!res || res.code !== 0) {
            const err = new Error((res && res.msg) || "network");
            err.kind = "network";
            throw err;
        }
        const body = String((res.data && res.data.body) || "");
        if (!body) {
            return null;
        }
        try {
            return JSON.parse(body);
        } catch (e) {
            return null;
        }
    }

    extractUrls(task) {
        const texts = [task.title || "", task.content || ""];
        (task.items || []).forEach((it) => {
            if (it && it.title) {
                texts.push(it.title);
            }
        });
        const seen = new Set();
        const out = [];
        texts.forEach((t) => {
            const m = String(t).match(/https?:\/\/[^\s<>"'）)】\]]+/g);
            if (!m) {
                return;
            }
            m.forEach((u) => {
                const url = u.replace(/[.,;:]+$/, "");
                if (!seen.has(url)) {
                    seen.add(url);
                    out.push(url);
                }
            });
        });
        return out;
    }

    async fetchPageTitleSafe(url) {
        try {
            const res = await proxyFetch(url, []);
            if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
                return "";
            }
            return this.extractTitle(res.body);
        } catch (e) {
            return "";
        }
    }

    async importDidaDialog() {
        if (!(this.data.settings.didaToken || "").trim()) {
            showMessage(this.i18n.didaNeedToken);
            try {
                this.openSetting();
            } catch (e) {
                // ignore
            }
            return;
        }
        let projects = [];
        try {
            showMessage(this.i18n.didaFetching);
            const data = await this.didaRequest("/open/v1/project", "GET", null);
            projects = Array.isArray(data) ? data : [];
        } catch (e) {
            showMessage(this.i18n.fetchFailed + this.errorText(e));
            return;
        }
        if (!projects.length) {
            showMessage(this.i18n.didaNoProject);
            return;
        }
        // 设置里已配置清单时直接导入，不再每次弹窗选择。
        const wanted = this.configuredDidaProjectIds();
        if (wanted.length) {
            const matched = this.matchDidaProjects(projects);
            if (!matched.length) {
                showMessage(this.i18n.didaProjectNotFound.replace("{n}", wanted.join(", ")));
                return;
            }
            await this.importDida(matched.map((p) => p.id));
            return;
        }
        this.showDialog({
            title: this.i18n.didaImport,
            fields: [{
                name: "projectId",
                label: this.i18n.didaChooseProject,
                type: "select",
                options: projects.map((p) => ({value: p.id, label: p.name || p.id})),
                value: projects[0].id,
            }],
            onOk: (v) => {
                this.importDida(v.projectId);
            },
        });
    }

    configuredDidaProjectIds() {
        return String(this.data.settings.didaProjectIds || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
    }

    matchDidaProjects(projects) {
        const wanted = this.configuredDidaProjectIds();
        if (!wanted.length) {
            return [];
        }
        return (projects || []).filter((p) => wanted.some((w) =>
            String(p.id) === w || String(p.name || "").trim().toLowerCase() === w.toLowerCase()));
    }

    async autoImportDida() {
        if (this.data.settings.didaAutoImport === false) {
            return;
        }
        if (!(this.data.settings.didaToken || "").trim()) {
            return;
        }
        if (!this.configuredDidaProjectIds().length) {
            return;
        }
        try {
            const data = await this.didaRequest("/open/v1/project", "GET", null);
            const projects = Array.isArray(data) ? data : [];
            const matched = this.matchDidaProjects(projects);
            if (!matched.length) {
                return;
            }
            await this.importDida(matched.map((p) => p.id), true);
        } catch (e) {
            // 启动自动拉取失败保持静默
        }
    }

    async importDida(projectIds, silent) {
        const ids = Array.isArray(projectIds) ? projectIds.filter(Boolean) : [projectIds].filter(Boolean);
        if (!ids.length || this.didaImporting) {
            return;
        }
        this.didaImporting = true;
        if (!silent) {
            showMessage(this.i18n.didaFetching);
        }
        try {
            const allTasks = [];
            for (let i = 0; i < ids.length; i++) {
                if (this.disposed) {
                    break;
                }
                const data = await this.didaRequest("/open/v1/project/" + encodeURIComponent(ids[i]) + "/data", "GET", null);
                const tasks = (data && Array.isArray(data.tasks)) ? data.tasks : [];
                tasks.forEach((t) => {
                    if (t) {
                        allTasks.push({task: t, projectId: ids[i]});
                    }
                });
            }
            const undone = allTasks.filter((x) => x.task.status !== 2 && !x.task.completedTime);
            const later = this.ensureLaterFeed();
            const existing = new Set((later.articles || []).map((a) => a.guid));
            const jobs = [];
            undone.forEach((x) => {
                this.extractUrls(x.task).forEach((url) => {
                    if (existing.has(url)) {
                        return;
                    }
                    existing.add(url);
                    jobs.push({task: x.task, projectId: x.projectId, url: url});
                });
            });
            if (!jobs.length) {
                if (!silent) {
                    showMessage(this.i18n.didaNoLinks);
                }
                this.didaImporting = false;
                return;
            }
            const titles = new Map();
            await runPool(jobs.map((j) => j.url), 3, async (url) => {
                titles.set(url, await this.fetchPageTitleSafe(url));
                return "";
            });
            jobs.forEach((j) => {
                later.articles.push({
                    id: uid(),
                    guid: j.url,
                    title: titles.get(j.url) || j.task.title || j.url,
                    link: j.url,
                    date: Date.now(),
                    summary: plain(j.task.content || "").slice(0, 300),
                    read: false,
                    starred: false,
                    docId: "",
                    hasContent: false,
                    author: "",
                    site: "",
                    excerpt: "",
                    image: "",
                    sourceId: "",
                    audio: "",
                    audioType: "",
                    video: "",
                    videoType: "",
                });
            });
            later.articles.sort((a, b) => (b.date || 0) - (a.date || 0));
            this.dirtyItems.add(LATER_ID);
            let marked = 0;
            if (this.data.settings.didaMarkDone !== false) {
                const projectOf = new Map();
                jobs.forEach((j) => {
                    if (j.task && j.task.id) {
                        projectOf.set(j.task.id, j.projectId);
                    }
                });
                const list = Array.from(projectOf.keys());
                // 并发 3 标记完成，避免导入几十条时长时间串行等待
                await runPool(list, 3, async (taskId) => {
                    try {
                        await this.didaRequest("/open/v1/project/" + encodeURIComponent(projectOf.get(taskId)) +
                            "/task/" + encodeURIComponent(taskId) + "/complete", "POST", null);
                        marked++;
                    } catch (e) {
                        // ignore single task failures
                    }
                });
            }
            await this.save();
            if (this.rendered && !this.disposed) {
                this.render();
            }
            showMessage(this.i18n.didaImported.replace("{n}", String(jobs.length)).replace("{k}", String(marked)));
            // 链接先落盘，正文在后台慢慢补，不阻塞导入
            this.fillLaterFullText(jobs.map((j) => j.url)).catch(() => undefined);
        } catch (e) {
            showMessage(this.i18n.fetchFailed + this.errorText(e));
        }
        this.didaImporting = false;
    }

    async loadCatalog() {
        if (this.catalog && this.wechatCatalog && this.anyfeederCatalog) {
            return this.catalog;
        }
        const loadCsv = async (file) => {
            try {
                const resp = await fetch("/plugins/" + this.name + "/lib/" + file);
                if (!resp.ok) {
                    return [];
                }
                return this.parseCatalog(await resp.text());
            } catch (e) {
                return [];
            }
        };
        // 三份清单互不影响，任一失败都只降级为空列表
        const [blogs, wechat, anyfeeder] = await Promise.all([
            this.catalog || loadCsv("blogs.csv"),
            this.wechatCatalog || loadCsv("wechat.csv"),
            this.anyfeederCatalog || loadCsv("anyfeeder.csv"),
        ]);
        this.catalog = blogs;
        this.wechatCatalog = wechat;
        this.anyfeederCatalog = anyfeeder;
        return this.catalog;
    }

    parseCatalog(text) {
        const out = [];
        String(text || "").split(/\r?\n/).forEach((line, index) => {
            if (index === 0 || !line.trim()) {
                return;
            }
            const parts = line.split(",");
            if (parts.length < 3) {
                return;
            }
            const tagsRaw = parts.pop().trim();
            const feed = parts.pop().trim();
            const site = parts.pop().trim();
            const name = parts.join(",").trim();
            if (!name || !/^https?:\/\//i.test(feed)) {
                return;
            }
            out.push({
                name: name,
                site: site,
                feed: feed,
                tags: tagsRaw.split(";").map((t) => t.trim()).filter(Boolean),
            });
        });
        return out;
    }

    async openDiscover() {
        this.selectMode = false;
        this.selected.clear();
        this.data.ui.view = "discover";
        this.discoverQuery = "";
        this.render();
        await this.loadCatalog();
        if (!this.disposed && this.data.ui.view === "discover") {
            this.render();
        }
    }

    discoverBody() {
        const q = String(this.discoverQuery || "").trim().toLowerCase();
        const subs = new Set(this.data.feeds.map((f) => f.url));
        const renderRow = (item) => {
            const subbed = subs.has(item.feed);
            return '<li class="b3-list-item rss-discover" data-act="subscribe" data-url="' + esc(item.feed) +
                '" data-title="' + esc(item.name) + '">' +
                '<span class="b3-list-item__graphic"><svg><use xlink:href="#' + (subbed ? "iconCheck" : "iconAdd") + '"></use></svg></span>' +
                '<span class="b3-list-item__text">' + esc(item.name) + "</span>" +
                '<span class="b3-list-item__meta">' + esc(subbed ? this.i18n.subscribed : this.i18n.subscribe) + "</span>" +
                "</li>";
        };
        const groupRow = (label) => '<li class="b3-list-item rss-group">' +
            '<span class="b3-list-item__text">' + esc(label) + "</span></li>";
        let html = "";
        const curated = BUILTIN_FEEDS.filter((it) => !q || it.name.toLowerCase().indexOf(q) >= 0);
        if (curated.length) {
            html += groupRow(this.i18n.discoverCurated);
            html += curated.map(renderRow).join("");
        }
        const wechat = (this.wechatCatalog || []).filter((it) => !q || it.name.toLowerCase().indexOf(q) >= 0);
        if (wechat.length) {
            html += groupRow(this.i18n.discoverWechat);
            html += wechat.map(renderRow).join("");
        }
        const anyAll = this.anyfeederCatalog || [];
        const anyList = anyAll.filter((it) => {
            if (!q) {
                return true;
            }
            const hay = (it.name + " " + (it.tags || []).join(" ")).toLowerCase();
            return hay.indexOf(q) >= 0;
        });
        if (anyList.length) {
            html += groupRow(this.i18n.discoverAnyfeeder);
            html += anyList.map(renderRow).join("");
        }
        const all = this.catalog || [];
        const list = all.filter((it) => {
            if (!q) {
                return true;
            }
            const hay = (it.name + " " + it.site + " " + (it.tags || []).join(" ")).toLowerCase();
            return hay.indexOf(q) >= 0;
        });
        if (list.length) {
            html += groupRow(this.i18n.discoverAll);
            html += list.slice(0, 300).map(renderRow).join("");
        }
        if (!html) {
            html = this.emptyHtml(this.i18n.discoverLoading);
        }
        return html;
    }

    async subscribeBuiltin(url, title) {
        await this.addFeedByUrl(url, title);
        if (!this.disposed && this.data.ui.view === "discover") {
            this.render();
        }
    }

    async addFeedByUrl(url, title) {
        const raw = String(url || "").trim();
        if (!raw) {
            return;
        }
        // 缺协议时补 https://，和后面的判重/抓取保持一致
        const feedUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "https://" + raw;
        if (this.findFeedByUrl(feedUrl)) {
            showMessage(this.i18n.alreadySubscribed);
            return;
        }
        // 用户主动重新订阅：清掉删除墓碑，否则下次加载会被过滤掉
        if (this.store.deletedUrls) {
            delete this.store.deletedUrls[this.normalizeFeedUrl(feedUrl)];
            delete this.store.deletedUrls[raw.toLowerCase()];
        }
        const feed = {
            id: uid(),
            url: feedUrl,
            title: title || feedUrl,
            folderId: "",
            iconUrl: "",
            siteUrl: "",
            articles: [],
            lastFetched: 0,
            error: "",
            etag: "",
            lastModified: "",
        };
        this.data.feeds.push(feed);
        this.dirtyItems.add(feed.id);
        await this.save();
        try {
            const res = await withRetry(() => this.fetchFeed(feed), 2);
            if (!res.notModified) {
                if (res.etag) {
                    feed.etag = res.etag;
                }
                if (res.lastModified) {
                    feed.lastModified = res.lastModified;
                }
                if (!title && res.parsed.title) {
                    feed.title = res.parsed.title;
                }
                if (res.parsed.icon) {
                    feed.iconUrl = res.parsed.icon;
                }
                if (res.parsed.siteUrl) {
                    feed.siteUrl = res.parsed.siteUrl;
                }
                await this.mergeItems(feed, res.parsed.items);
            }
            feed.lastFetched = Date.now();
            feed.error = "";
            await this.save();
            showMessage(this.i18n.fetchDone);
        } catch (e) {
            feed.error = this.errorText(e);
            await this.save();
            showMessage(this.i18n.fetchFailed + this.errorText(e));
        }
    }

    openNode(kind, id) {
        this.selectMode = false;
        this.selected.clear();
        this.feedSelectMode = false;
        this.selectedFeeds.clear();
        this.data.ui.view = "list";
        this.data.ui.activeKind = kind;
        this.data.ui.activeId = id;
        // 主页面里的搜索词只用于筛订阅源，进入列表后不再沿用（否则列表会被莫名过滤空）
        this.data.ui.query = "";
        this.data.ui.searchOpen = false;
        this.visibleCount = this.pageSizeFor(this.currentViewMode());
        this.save();
        this.render();
        // 目标范围的文章分片可能还在后台加载：补齐后只刷新列表，避免首次进入显示不全
        this.ensureViewArticlesLoaded().then((loaded) => {
            if (loaded && this.rendered && this.data.ui.view === "list") {
                try {
                    this.renderBody();
                } catch (e) {
                    // ignore
                }
            }
        }).catch(() => undefined);
    }

    showListMenu(anchor, ev) {
        const pos = this.menuPos(anchor, ev);
        const ui = this.data.ui;
        const items = [
            {icon: this.refreshing ? "iconClose" : "iconRefresh",
                label: this.refreshing ? this.i18n.refreshCancel : this.i18n.refresh,
                accelerator: "F5",
                click: () => (this.refreshing ? this.cancelRefresh() : this.refreshScoped(false))},
            {icon: "iconSelect", label: this.i18n.selectMode, click: () => this.toggleSelectMode()},
            {icon: "iconFocus", label: this.i18n.filterFromSearch, click: () => this.editViewDialog()},
        ];
        // 呈现视图切换：紧凑 / 摘要 / 全文，按当前数据源各自记忆（radio 打勾）
        const mode = this.currentViewMode();
        items.push("-");
        items.push({icon: mode === "compact" ? "iconCheck" : "iconList",
            label: this.i18n.viewCompact, click: () => this.setViewMode("compact")});
        items.push({icon: mode === "summary" ? "iconCheck" : "iconAlignCenter",
            label: this.i18n.viewSummary, click: () => this.setViewMode("summary")});
        items.push({icon: mode === "expanded" ? "iconCheck" : "iconPreview",
            label: this.i18n.viewExpanded, click: () => this.setViewMode("expanded")});
        // 与树视图里文件夹/订阅源的「更多」保持一致：订阅源用「编辑源」，文件夹仍为重命名
        const isView = ui.activeKind === "view";
        const isFolder = ui.activeKind === "folder";
        const isFeed = ui.activeKind === "feed" && ui.activeId !== LATER_ID;
        if (isView) {
            items.push("-");
            items.push({icon: "iconEdit", label: this.i18n.viewEdit, click: () => this.editViewDialog(ui.activeId)});
        }
        if (isFolder || isFeed) {
            items.push("-");
            if (isFeed) {
                items.push({icon: "iconEdit", label: this.i18n.feedEdit, accelerator: "F2", click: () => this.editFeedDialog(ui.activeId)});
                const feed = this.feedById(ui.activeId);
                if (feed) {
                    items.push({
                        icon: feed.autoFullText ? "iconCheck" : "iconDownload",
                        label: this.i18n.autoFullText,
                        click: () => this.toggleAutoFullText(feed.id),
                    });
                }
            } else {
                items.push({icon: "iconEdit", label: this.i18n.rename, click: () => this.renameNode(ui.activeKind, ui.activeId)});
            }
            items.push({icon: "iconTrashcan", label: this.i18n.remove, click: () => this.removeNode(ui.activeKind, ui.activeId)});
        }
        this.showMenuAt(items, pos.x, pos.y);
    }

    // 文章多选：常用操作收进一个「更多」菜单，避免顶栏塞满按钮
    showBatchMenu(anchor, ev) {
        const pos = this.menuPos(anchor, ev);
        this.showMenuAt([
            {icon: "iconCheck", label: this.i18n.markRead, click: () => this.batchSetRead(true)},
            {icon: "iconUncheck", label: this.i18n.markUnread, click: () => this.batchSetRead(false)},
            {icon: "iconStar", label: this.i18n.star, click: () => this.batchStar()},
            "-",
            {icon: "iconTrashcan", label: this.i18n.remove, click: () => this.batchDelete()},
        ], pos.x, pos.y);
    }

    // 订阅源多选：同上，多一个「移动到」
    showFeedBatchMenu(anchor, ev) {
        const pos = this.menuPos(anchor, ev);
        this.showMenuAt([
            {icon: "iconCheck", label: this.i18n.markRead, click: () => this.batchFeedRead(true)},
            {icon: "iconUncheck", label: this.i18n.markUnread, click: () => this.batchFeedRead(false)},
            {icon: "iconStar", label: this.i18n.star, click: () => this.batchFeedStar()},
            {icon: "iconMove", label: this.i18n.moveTo, click: () => this.batchFeedMoveDialog()},
            "-",
            {icon: "iconTrashcan", label: this.i18n.remove, click: () => this.batchFeedDelete()},
        ], pos.x, pos.y);
    }

    // 多选移动：复用编辑源的文件夹下拉，确认后按 moveFeedToFolder 同款逻辑批量移动
    batchFeedMoveDialog() {
        const list = this.selectedFeedList();
        if (!list.length) {
            return;
        }
        this.showDialog({
            title: this.i18n.moveTo,
            fields: [{
                name: "folderId",
                label: this.i18n.chooseFolder,
                type: "select",
                options: this.folderOptions(),
                value: "",
            }],
            onOk: (v) => {
                this.batchFeedMoveTo(v.folderId || "");
            },
        });
    }

    batchFeedMoveTo(folderId) {
        if (folderId && !this.folderById(folderId)) {
            return;
        }
        const list = this.selectedFeedList();
        let order = this.feedScopeList(folderId || "").reduce((m, f) => Math.max(m, Number(f.order) || 0), 0);
        let moved = 0;
        list.forEach((feed) => {
            if (!feed || feed.isLater) {
                return;
            }
            if ((feed.folderId || "") === (folderId || "")) {
                return;
            }
            feed.folderId = folderId || "";
            feed.order = ++order;
            moved += 1;
        });
        if (!moved) {
            return;
        }
        if (folderId) {
            this.data.ui.expanded[folderId] = true;
        }
        this.selectedFeeds.clear();
        this.save();
        this.render();
    }

    showMoreMenu(kind, id, anchor, ev) {
        const pos = this.menuPos(anchor, ev);
        // 视图：内置视图只改名称/图标，自定义视图可改规则并删除
        if (kind === "view") {
            const v = this.viewById(id);
            const isLater = !!(v && v.rule && v.rule.type === "later");
            const items = isLater
                ? [
                    {icon: "iconBookmark", label: this.i18n.addLater, click: () => this.addLaterDialog()},
                    {icon: "iconCheck", label: this.i18n.didaImport, click: () => this.importDidaDialog()},
                    "-",
                    {icon: "iconEdit", label: this.i18n.viewEdit, click: () => this.editViewDialog(id)},
                ]
                : [{icon: "iconEdit", label: this.i18n.viewEdit, click: () => this.editViewDialog(id)}];
            if (v && !v.system) {
                items.push("-");
                items.push({icon: "iconTrashcan", label: this.i18n.remove, click: () => this.removeView(id)});
            }
            this.showMenuAt(items, pos.x, pos.y);
            return;
        }
        // 订阅源统一用「编辑源」；文件夹保留重命名
        const items = [];
        if (kind === "feed") {
            const target = this.feedById(id);
            if (target) {
                items.push({
                    icon: target.autoFullText ? "iconCheck" : "iconDownload",
                    label: this.i18n.autoFullText,
                    click: () => this.toggleAutoFullText(id),
                });
            }
            items.push({icon: "iconEdit", label: this.i18n.feedEdit, accelerator: "F2", click: () => this.editFeedDialog(id)});
        } else {
            items.push({icon: "iconEdit", label: this.i18n.rename, click: () => this.renameNode(kind, id)});
        }
        items.push("-");
        items.push({icon: "iconTrashcan", label: this.i18n.remove, click: () => this.removeNode(kind, id)});
        this.showMenuAt(items, pos.x, pos.y);
    }

    closeMenu() {
        if (this.menuObj) {
            try {
                this.menuObj.close();
            } catch (e) {
                // 已关闭
            }
            this.menuObj = null;
        }
    }

    menuPos(anchor, ev) {
        if (ev && typeof ev.clientX === "number" && (ev.clientX || ev.clientY)) {
            return {x: ev.clientX, y: ev.clientY};
        }
        if (anchor && anchor.getBoundingClientRect) {
            const rect = anchor.getBoundingClientRect();
            return {x: rect.left, y: rect.bottom};
        }
        return {x: 24, y: 80};
    }

    showMenuAt(items, x, y) {
        this.closeMenu();
        // 原生 Menu 用 data-name 判断「是否已打开」：同名菜单会被当成已打开而忽略，
        // 所以每次都用唯一名字，连续点多次也能正常弹出。
        const menuName = "rss-reader-menu-" + (this.menuSeq = (this.menuSeq || 0) + 1);
        const menu = new Menu(menuName);
        items.forEach((item) => {
            // 按需求不渲染分割线：所有菜单项连续排列
            if (item === "-") {
                return;
            }
            menu.addItem({
                icon: item.icon,
                label: item.label,
                // 原生 accelerator：菜单项右侧显示快捷键灰字（仅提示，不注册全局热键）
                accelerator: item.accelerator,
                click: () => {
                    if (typeof item.click === "function") {
                        item.click();
                    }
                },
            });
        });
        this.menuObj = menu;
        if (this.isMobileUI() && typeof menu.fullscreen === "function") {
            menu.fullscreen();
        } else {
            menu.open({x: x, y: y});
        }
    }

    showMainMenu(anchor, ev) {
        const pos = this.menuPos(anchor, ev);
        this.showMenuAt([
            {icon: "iconAdd", label: this.i18n.addFeed, click: () => this.addFeedDialog()},
            {icon: "iconAdd", label: this.i18n.addFolder, click: () => this.addFolderDialog()},
            {icon: "iconSearch", label: this.i18n.discover, click: () => this.openDiscover()},
            {icon: "iconFocus", label: this.i18n.viewNew, click: () => this.editViewDialog()},
            {icon: "iconSelect", label: this.i18n.selectFeeds, click: () => {
                this.feedSelectMode = true;
                this.selectedFeeds.clear();
                this.render();
            }},
            {icon: "iconDownload", label: this.i18n.importOpml, click: () => this.importOpml()},
            {icon: "iconUpload", label: this.i18n.exportOpml, click: () => this.exportOpml()},
            "-",
            // 订阅源排序：当前方式打勾（用勾选图标表达选中，原生 Menu 不支持勾选项）
            {icon: this.data.ui.treeSort === "name" ? "iconCheck" : "iconSort", label: this.i18n.sortName, click: () => this.setTreeSort("name")},
            {icon: this.data.ui.treeSort === "unread" ? "iconCheck" : "iconSort", label: this.i18n.sortUnread, click: () => this.setTreeSort("unread")},
            {icon: this.data.ui.treeSort === "recent" ? "iconCheck" : "iconSort", label: this.i18n.sortRecent, click: () => this.setTreeSort("recent")},
            // 手动排序：由订阅源行的拖拽顺序决定，拖拽后会自动切到这一档
            {icon: this.data.ui.treeSort === "manual" ? "iconCheck" : "iconSort", label: this.i18n.sortManual, click: () => this.setTreeSort("manual")},
            "-",
            {icon: "iconTrashcan", label: this.i18n.cleanReadDocs, click: () => this.cleanReadDocs()},
            "-",
            {icon: "iconSettings", label: this.i18n.openSettings, click: () => {
                try {
                    this.openSetting();
                } catch (e) {
                    showMessage(this.i18n.openSettings);
                }
            }},
        ], pos.x, pos.y);
    }

    opmlEscape(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ({
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&apos;",
        }[c]));
    }

    exportOpmlText() {
        const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">', "<head>",
            "<title>SiYuan RSS Reader</title>", "</head>", "<body>"];
        const feedLine = (feed) => {
            // 稍后读与乔木精选没有订阅地址，写入空 xmlUrl 会生成无效 OPML 条目。
            if (!feed.url) {
                return "";
            }
            return '<outline type="rss" text="' + this.opmlEscape(feed.title) +
                '" title="' + this.opmlEscape(feed.title) + '" xmlUrl="' + this.opmlEscape(feed.url) + '" />';
        };
        this.data.feeds.forEach((feed) => {
            if (feed.folderId && this.folderById(feed.folderId)) {
                return;
            }
            lines.push(feedLine(feed));
        });
        this.data.folders.forEach((folder) => {
            const name = this.opmlEscape(folder.name);
            lines.push('<outline text="' + name + '" title="' + name + '">');
            this.data.feeds.forEach((feed) => {
                if (feed.folderId === folder.id) {
                    lines.push("  " + feedLine(feed));
                }
            });
            lines.push("</outline>");
        });
        lines.push("</body>", "</opml>");
        return lines.join("\n");
    }

    exportOpml() {
        const text = this.exportOpmlText();
        const done = () => showMessage(this.i18n.copied);
        const failed = () => {
            if (this.dialogEl) {
                this.closeDialog();
            }
            this.showDialog({
                title: this.i18n.exportOpml,
                fields: [{name: "opml", label: "OPML", value: text}],
                onOk: (v) => {
                    this.copyText(v.opml).catch(() => undefined);
                },
            });
            showMessage(this.i18n.copyFailed);
        };
        this.copyText(text).then(done).catch(failed);
    }

    copyText(text) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText(text);
        }
        return new Promise((resolve, reject) => {
            try {
                const area = document.createElement("textarea");
                area.value = text;
                area.style.position = "fixed";
                area.style.opacity = "0";
                document.body.appendChild(area);
                area.select();
                const ok = document.execCommand("copy");
                area.remove();
                if (ok) {
                    resolve();
                } else {
                    reject(new Error("copy"));
                }
            } catch (e) {
                reject(e);
            }
        });
    }

    importOpml() {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".opml,.xml,text/xml,application/xml";
        input.style.display = "none";
        document.body.appendChild(input);
        input.addEventListener("change", async () => {
            const file = input.files && input.files[0];
            input.remove();
            if (!file) {
                return;
            }
            if (typeof file.text === "function") {
                this.applyOpml(await file.text());
                return;
            }
            const reader = new FileReader();
            reader.onload = () => this.applyOpml(String(reader.result || ""));
            reader.onerror = () => showMessage(this.i18n.opmlInvalid);
            reader.readAsText(file);
        });
        input.click();
    }

    async applyOpml(text) {
        let doc = null;
        try {
            doc = new DOMParser().parseFromString(text, "text/xml");
        } catch (e) {
            doc = null;
        }
        if (!doc || doc.getElementsByTagName("parsererror").length) {
            showMessage(this.i18n.opmlInvalid);
            return;
        }
        const body = doc.querySelector("body");
        if (!body) {
            showMessage(this.i18n.opmlInvalid);
            return;
        }
        let added = 0;
        const walk = (node, folderId) => {
            Array.from(node.children).forEach((el) => {
                if (el.tagName.toLowerCase() !== "outline") {
                    return;
                }
                const xmlUrl = el.getAttribute("xmlUrl") || el.getAttribute("xmlurl") || "";
                const title = el.getAttribute("text") || el.getAttribute("title") || "";
                if (xmlUrl) {
                    if (this.findFeedByUrl(xmlUrl)) {
                        return;
                    }
                    this.data.feeds.push({
                        id: uid(),
                        url: xmlUrl,
                        title: title || xmlUrl,
                        folderId: folderId || "",
                        articles: [],
                        lastFetched: 0,
                        error: "",
                        etag: "",
                        lastModified: "",
                    });
                    added++;
                    return;
                }
                if (!el.children.length) {
                    return;
                }
                let nextFolderId = folderId;
                const name = (title || "").trim();
                if (name) {
                    const exist = this.data.folders.find((f) => f.name === name);
                    if (exist) {
                        nextFolderId = exist.id;
                    } else {
                        const folder = {id: uid(), name: name};
                        this.data.folders.push(folder);
                        nextFolderId = folder.id;
                    }
                }
                walk(el, nextFolderId);
            });
        };
        walk(body, "");
        await this.save();
        this.render();
        if (!added) {
            showMessage(this.i18n.opmlEmpty);
            return;
        }
        showMessage(this.i18n.opmlImported.replace("{n}", String(added)));
        this.refreshFeeds(true);
    }

    findArticle(id) {
        if (this.articleIndexDirty || !this.articleIndex) {
            const map = new Map();
            this.data.feeds.forEach((feed) => {
                (feed.articles || []).forEach((article) => {
                    map.set(article.id, {feed: feed, article: article});
                });
            });
            this.articleIndex = map;
            this.articleIndexDirty = false;
        }
        return this.articleIndex.get(id) || null;
    }

    toggleStar(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        hit.article.starred = !hit.article.starred;
        this.dirtyItems.add(hit.feed.id);
        this.save();
        // 预览页不重绘整篇；列表行本身不显示星标，只有收藏视图需要移除该行
        if (this.preview) {
            return;
        }
        const v = this.data.ui.activeKind === "view" ? this.viewById(this.data.ui.activeId) : null;
        if (v && v.rule && v.rule.type === "starred") {
            this.renderBody();
        }
    }

    async markAllRead() {
        // 全部视图下若还有源没加载，先补齐再标记，避免只标了已加载的部分
        await this.ensureViewArticlesLoaded();
        const items = this.articlesFor();
        if (!items.length) {
            return;
        }
        if (this.data.ui.activeKind === "view" && this.data.ui.activeId === "all") {
            const ok = await this.ask(this.i18n.confirmMarkAllRead.replace("{n}", String(items.length)));
            if (!ok) {
                return;
            }
        }
        items.forEach((x) => {
            x.a.read = true;
            x.a.lastSeen = Date.now();
            this.dirtyItems.add(x.feed.id);
        });
        this.save();
        this.render();
    }
    folderOptions() {
        const opts = [{value: "", label: this.i18n.rootFolder}];
        this.data.folders.forEach((f) => {
            opts.push({value: f.id, label: f.name});
        });
        return opts;
    }

    // 二次确认：用思源原生确认弹窗（Promise 包装回调式的 siyuan.confirm）。
    // 任意方式关闭（取消按钮 / Esc / 关闭图标）都会走 cancel 回调，
    // 所以 Promise 一定会结算，调用方不会卡在 await 上。
    // 弹窗正文是按 HTML 插入的，这里先转义，防止订阅源标题里的尖括号破坏结构。
    ask(message) {
        return new Promise((resolve) => {
            let settled = false;
            const done = (ok) => {
                if (settled) {
                    return;
                }
                settled = true;
                resolve(ok);
            };
            try {
                siyuan.confirm(this.i18n.dockTitle, esc(message), () => done(true), () => done(false));
            } catch (e) {
                done(false);
            }
        });
    }

    addFolderDialog() {
        this.showDialog({
            title: this.i18n.addFolder,
            fields: [{name: "name", label: this.i18n.folderName, hint: this.i18n.folderNameHint}],
            onOk: (v) => {
                if (!v.name) {
                    return false;
                }
                this.data.folders.push({id: uid(), name: v.name});
                this.save();
                this.render();
            },
        });
    }

    addFeedDialog() {
        const ui = this.data.ui;
        this.showDialog({
            title: this.i18n.addFeed,
            fields: [
                {name: "url", label: this.i18n.feedUrl, hint: this.i18n.feedUrlHint, placeholder: "https://"},
                {name: "title", label: this.i18n.feedName, hint: this.i18n.feedNameHint},
                {
                    name: "folderId",
                    label: this.i18n.chooseFolder,
                    hint: this.i18n.chooseFolderHint,
                    type: "select",
                    options: this.folderOptions(),
                    value: ui.activeKind === "folder" ? ui.activeId : "",
                },
            ],
            onOk: async (v) => {
                const raw = String(v.url || "").trim();
                if (!raw) {
                    showMessage(this.i18n.invalidUrl);
                    return false;
                }
                // 缺协议自动补 https://（和链接、稍后读保持一致）
                const feedUrl = /^https?:\/\//i.test(raw) ? raw : "https://" + raw;
                if (this.findFeedByUrl(feedUrl)) {
                    showMessage(this.i18n.alreadySubscribed);
                    return false;
                }
                if (this.store.deletedUrls) {
                    delete this.store.deletedUrls[this.normalizeFeedUrl(feedUrl)];
                    delete this.store.deletedUrls[raw.toLowerCase()];
                }
                const feed = {
                    id: uid(),
                    url: feedUrl,
                    title: v.title || feedUrl,
                    folderId: v.folderId || "",
                    iconUrl: "",
                    articles: [],
                    lastFetched: 0,
                    error: "",
                    etag: "",
                    lastModified: "",
                };
                try {
                    const res = await withRetry(() => this.fetchFeed(feed), 2);
                    if (!res.notModified) {
                        if (res.etag) {
                            feed.etag = res.etag;
                        }
                        if (res.lastModified) {
                            feed.lastModified = res.lastModified;
                        }
                        if (!v.title && res.parsed.title) {
                            feed.title = res.parsed.title;
                        }
                        if (res.parsed.icon) {
                            feed.iconUrl = res.parsed.icon;
                        }
                        if (res.parsed.siteUrl) {
                            feed.siteUrl = res.parsed.siteUrl;
                        }
                        await this.mergeItems(feed, res.parsed.items);
                    }
                    feed.lastFetched = Date.now();
                    this.data.feeds.push(feed);
                    await this.save();
                    this.render();
                    showMessage(this.i18n.fetchDone);
                } catch (e) {
                    showMessage(this.i18n.fetchFailed + this.errorText(e));
                    return false;
                }
            },
        });
    }

    // 订阅源「编辑源」：可改名称、订阅地址与所属文件夹；地址变更后重置缓存与退避并立即重抓
    editFeedDialog(id) {
        const feed = this.feedById(id);
        if (!feed) {
            return;
        }
        const oldUrl = feed.url || "";
        this.showDialog({
            title: this.i18n.feedEdit,
            fields: [
                {name: "title", label: this.i18n.feedName, hint: this.i18n.feedNameHint, value: feed.title || ""},
                {
                    name: "url",
                    label: this.i18n.feedUrl,
                    hint: this.i18n.feedUrlHint,
                    placeholder: "https://",
                    value: oldUrl,
                },
                {
                    name: "folderId",
                    label: this.i18n.chooseFolder,
                    hint: this.i18n.chooseFolderHint,
                    type: "select",
                    options: this.folderOptions(),
                    value: feed.folderId || "",
                },
            ],
            onOk: async (v) => {
                const raw = String(v.url || "").trim();
                if (!raw) {
                    showMessage(this.i18n.invalidUrl);
                    return false;
                }
                // 与原「添加订阅」一致：缺协议自动补 https://
                const feedUrl = /^https?:\/\//i.test(raw) ? raw : "https://" + raw;
                const dup = this.findFeedByUrl(feedUrl);
                if (dup && dup.id !== feed.id) {
                    showMessage(this.i18n.alreadySubscribed);
                    return false;
                }
                const title = String(v.title || "").trim();
                const urlChanged = feedUrl !== oldUrl;
                const titleChanged = !!title && title !== feed.title;
                if (title) {
                    feed.title = title;
                }
                feed.folderId = v.folderId || "";
                if (urlChanged) {
                    feed.url = feedUrl;
                    // 地址变了：旧的缓存头、错误与退避全部作废
                    feed.etag = "";
                    feed.lastModified = "";
                    feed.error = "";
                    feed.failCount = 0;
                    feed.nextRetryAt = 0;
                    feed.lastFetched = 0;
                    if (this.store.deletedUrls) {
                        delete this.store.deletedUrls[this.normalizeFeedUrl(feedUrl)];
                        delete this.store.deletedUrls[raw.toLowerCase()];
                    }
                }
                if (titleChanged) {
                    this.clearPathCache();
                    if ((feed.articles || []).some((a) => a.docId)) {
                        showMessage(this.i18n.renamePathHint);
                    }
                }
                this.dirtyFeeds.add(feed.id);
                this.save();
                this.render();
                if (!urlChanged) {
                    showMessage(this.i18n.feedEditDone);
                    return;
                }
                // 换了地址立即抓一次，不用等下一轮刷新
                try {
                    const res = await withRetry(() => this.fetchFeed(feed), 2);
                    if (!res.notModified) {
                        // 合并前必须先把旧分片读进内存，否则写回时会把历史月份当成已删除
                        await this.ensureFeedLoaded(feed);
                        await this.mergeItems(feed, res.parsed.items);
                        if (!title && res.parsed.title) {
                            feed.title = res.parsed.title;
                        }
                        if (res.etag) {
                            feed.etag = res.etag;
                        }
                        if (res.lastModified) {
                            feed.lastModified = res.lastModified;
                        }
                        if (!feed.iconUrl && res.parsed.icon) {
                            feed.iconUrl = res.parsed.icon;
                        }
                        if (!feed.siteUrl && res.parsed.siteUrl) {
                            feed.siteUrl = res.parsed.siteUrl;
                        }
                    }
                    feed.error = "";
                    feed.failCount = 0;
                    feed.nextRetryAt = 0;
                    feed.lastFetched = Date.now();
                    showMessage(this.i18n.fetchDone);
                } catch (e) {
                    feed.error = this.errorText(e);
                    const fails = (feed.failCount || 0) + 1;
                    feed.failCount = fails;
                    feed.nextRetryAt = Date.now() + this.feedBackoffMs(e, fails);
                    showMessage(this.i18n.fetchFailed + this.errorText(e));
                }
                this.dirtyFeeds.add(feed.id);
                this.save();
                this.render();
            },
        });
    }

    renameNode(kind, id) {
        const node = kind === "folder" ? this.folderById(id) : this.feedById(id);
        if (!node) {
            return;
        }
        this.showDialog({
            title: this.i18n.rename,
            fields: [{
                name: "name",
                label: kind === "folder" ? this.i18n.folderName : this.i18n.feedName,
                value: kind === "folder" ? node.name : node.title,
            }],
            onOk: (v) => {
                if (!v.name) {
                    return false;
                }
                if (kind === "folder") {
                    node.name = v.name;
                } else {
                    node.title = v.name;
                    // 改名后旧路径缓存已失效。
                    this.clearPathCache();
                    // 存档路径由订阅源标题推导，改名后旧文档不会自动迁走。
                    if ((node.articles || []).some((a) => a.docId)) {
                        showMessage(this.i18n.renamePathHint);
                    }
                }
                this.save();
                this.render();
            },
        });
    }

    async removeNode(kind, id) {
        const okText = kind === "folder" ? this.i18n.confirmRemoveFolder : this.i18n.confirmRemoveFeed;
        if (!(await this.ask(okText))) {
            return;
        }
        const ui = this.data.ui;
        if (kind === "folder") {
            this.data.folders = this.data.folders.filter((f) => f.id !== id);
            delete this.data.ui.expanded[id];
            this.data.feeds.forEach((f) => {
                if (f.folderId === id) {
                    f.folderId = "";
                }
            });
            this.clearPathCache();
        } else {
            const feed = this.feedById(id);
            // 删除前先加载文章，才能提示并处理该源下已保存的文档
            if (feed) {
                await this.ensureFeedLoaded(feed);
            }
            const docIds = feed ? (feed.articles || []).map((a) => a.docId).filter((x) => isDocId(x)) : [];
            if (docIds.length) {
                const alsoDocs = await this.ask(this.i18n.confirmRemoveDocs.replace("{n}", String(docIds.length)));
                if (alsoDocs) {
                    for (let i = 0; i < docIds.length; i++) {
                        try {
                            await apiPost("/api/filetree/removeDocByID", {id: docIds[i]});
                        } catch (e) {
                            // 单篇删除失败不影响后续
                        }
                    }
                }
            }
            if (feed && feed.url) {
                // 记下墓碑：多端同步后旧 meta 不会再把这个源带回来
                this.store.deletedUrls = this.store.deletedUrls || {};
                this.store.deletedUrls[this.normalizeFeedUrl(feed.url)] = Date.now();
            }
            this.data.feeds = this.data.feeds.filter((f) => f.id !== id);
            (feed && Array.isArray(feed.shards) ? feed.shards : []).forEach((m) => this.queueRemove(itemsFile(id, m)));
            this.queueRemove(itemsFile(id));
            // 正文文件体积远大于索引，必须一并清理，否则永久残留。
            this.removeContentsFiles(feed || {id: id});
            delete this.contents[id];
            this.contentsMonths.delete(id);
            this.contentMonthOf.delete(id);
            this.contentTouch.delete(id);
            this.contentsPinned.delete(id);
            this.articleIndexDirty = true;
        }
        if (ui.activeKind === kind && ui.activeId === id) {
            ui.view = "tree";
            ui.activeKind = "view";
            ui.activeId = "all";
        }
        await this.saveNow();
        this.render();
    }

    async mergeItems(feed, items) {
        this.articleIndexDirty = true;
        const seen = new Map();
        (feed.articles || []).forEach((a) => seen.set(a.guid, a));
        // 只有「新文章」或「原本没有正文」的文章才需要读写正文分片；
        // 稳定刷新（没有新内容）完全不碰正文文件，大源的磁盘 IO 省在这里。
        const needContent = items.filter((item) => !!item.guid && !!item.content &&
            (!seen.get(item.guid) || (!seen.get(item.guid).hasContent && !seen.get(item.guid).bodyPruned)));
        const needSet = new Set(needContent.map((item) => item.guid));
        let store = null;
        if (needContent.length) {
            store = await this.ensureContentMonths(feed, needContent.map((item) =>
                this.contentMonthOfArticle(seen.get(item.guid) || item)));
        }
        // 只有真正发生变化才标脏，避免每次刷新都整份重写 items 文件。
        let changed = false;
        items.forEach((item) => {
            if (item.guid && item.content && store && needSet.has(item.guid)) {
                const month = this.contentMonthOfArticle(seen.get(item.guid) || item);
                store[item.guid] = item.content;
                this.contentMonthOf.get(feed.id).set(item.guid, month);
                this.markContentDirty(feed, month);
                // 正文变了，搜索结果缓存要失效，否则仍匹配旧文本
                this.plainCache.delete(feed.id + " " + item.guid);
                changed = true;
            }
            const exist = seen.get(item.guid);
            if (exist) {
                // 本地状态优先：read / starred / docId / hasContent 只补不清，
                // 新抓到的数据不覆盖本地已有的有效状态。
                if (item.date && (!exist.date || item.date > exist.date)) {
                    // 源站修正发布时间时同步，否则列表排序会长期落后。
                    exist.date = item.date;
                    changed = true;
                }
                if (!exist.summary && item.summary) {
                    exist.summary = item.summary;
                    changed = true;
                }
                if (!exist.link && item.link) {
                    exist.link = item.link;
                    changed = true;
                }
                if (item.content && !exist.hasContent && !exist.bodyPruned) {
                    exist.hasContent = true;
                    changed = true;
                }
                if (item.audio && !exist.audio) {
                    exist.audio = item.audio;
                    exist.audioType = item.audioType || "";
                    changed = true;
                }
                if (item.image && !exist.image) {
                    exist.image = item.image;
                    changed = true;
                }
                if (item.video && !exist.video) {
                    exist.video = item.video;
                    exist.videoType = item.videoType || "";
                    changed = true;
                }
                return;
            }
            const article = {
                id: uid(),
                guid: item.guid,
                title: item.title,
                link: item.link,
                date: item.date || Date.now(),
                lastSeen: 0,
                summary: item.summary || "",
                read: false,
                starred: false,
                docId: "",
                hasContent: !!item.content,
                author: item.author || "",
                site: item.site || "",
                excerpt: item.excerpt || "",
                image: item.image || "",
                sourceId: item.sourceId || "",
                audio: item.audio || "",
                audioType: item.audioType || "",
                video: item.video || "",
                videoType: item.videoType || "",
            };
            feed.articles.push(article);
            seen.set(article.guid, article);
            changed = true;
        });
        feed.articles.sort((a, b) => (b.date || 0) - (a.date || 0));
        if (changed) {
            this.dirtyItems.add(feed.id);
        }
    }

    async fetchFeed(feed) {
        const headers = [];
        if (feed.etag) {
            headers.push({"If-None-Match": feed.etag});
        }
        if (feed.lastModified) {
            headers.push({"If-Modified-Since": feed.lastModified});
        }
        const res = await proxyFetch(feed.url, headers);
        if (res.status === 304) {
            return {notModified: true};
        }
        if (res.status && (res.status < 200 || res.status >= 300)) {
            const err = new Error("http " + res.status);
            err.kind = res.status >= 500 ? "retry" : "http";
            err.status = res.status;
            throw err;
        }
        let parsed;
        try {
            parsed = parseFeedXml(res.body, feed.url);
        } catch (e) {
            const err = new Error((e && e.message) || "parse");
            err.kind = "parse";
            throw err;
        }
        return {
            notModified: false,
            parsed: parsed,
            etag: headerValue(res.headers, "etag"),
            lastModified: headerValue(res.headers, "last-modified"),
        };
    }

    // 失败退避：权限/不存在/解析类错误隔天再试；网络和 5xx 指数退避，最多 6 小时。
    // 退避时长带 ±25% 抖动：同轮失败的源不会在同一时刻到期，下轮不会集中抢车道。
    feedBackoffMs(e, failCount) {
        const status = e && e.status;
        const kind = (e && e.kind) || "";
        let ms;
        if (kind === "parse") {
            ms = 24 * 3600 * 1000;
        } else if (status === 401 || status === 403 || status === 404 || status === 410) {
            ms = 24 * 3600 * 1000;
        } else if (status === 429) {
            ms = 60 * 60 * 1000;
        } else if (status >= 400 && status < 500) {
            ms = 6 * 3600 * 1000;
        } else {
            const base = 30 * 60 * 1000;
            ms = Math.min(base * Math.pow(2, Math.max(0, failCount - 1)), 6 * 3600 * 1000);
        }
        return Math.round(ms * (0.75 + Math.random() * 0.5));
    }

    // 按源自适应刷新间隔：取最近 10 篇文章的发布间隔中位数 / 4，最短不低于全局巡检间隔。
    // 月更/年更源因此不会被每轮巡检空拉（手动刷新不受此限制）。没有发布历史时返回 0 = 每轮都检查。
    feedAdaptiveIntervalMs(feed) {
        const times = (feed.articles || [])
            .map((a) => Number(a.date) || 0)
            .filter((t) => t > 0)
            .sort((a, b) => b - a)
            .slice(0, 10);
        const gaps = [];
        for (let i = 1; i < times.length; i++) {
            const g = times[i - 1] - times[i];
            if (g > 0) {
                gaps.push(g);
            }
        }
        if (!gaps.length) {
            return 0;
        }
        gaps.sort((a, b) => a - b);
        const median = gaps[Math.floor(gaps.length / 2)];
        const minMs = Math.max(30, parseInt(this.data.settings.refreshMinutes, 10) || 1440) * 60000;
        return Math.max(minMs, Math.round(median / 4));
    }

    errorText(e) {
        const kind = (e && e.kind) || "";
        const msg = (e && e.message) || "error";
        if (kind === "http") {
            return this.i18n.errHttp + (e.status || "");
        }
        if (kind === "network" || kind === "retry") {
            return this.i18n.errNetwork;
        }
        if (kind === "parse" || msg === "xml" || msg === "format") {
            return this.i18n.errParse;
        }
        return msg;
    }

    // 当前所处的订阅源 / 文件夹列表只刷它自己；其他情况（首页、视图）返回 null 表示刷全部
    scopeFeedsForCurrent() {
        const ui = this.data.ui;
        if (ui.view !== "list") {
            return null;
        }
        if (ui.activeKind === "feed") {
            if (ui.activeId === LATER_ID) {
                return [];
            }
            const feed = this.feedById(ui.activeId);
            return feed && feed.url ? [feed] : [];
        }
        if (ui.activeKind === "folder") {
            return this.data.feeds.filter((f) => f.url && f.folderId === ui.activeId);
        }
        return null;
    }

    // 全量刷新周期：中止后再刷新时，跳过本周期内已经刷过的源，从中断处继续。
    // 周期超过刷新间隔（或已正常结束）后自动作废，下一轮重新从头开始。
    refreshCycleInfo() {
        const ui = this.data.ui || (this.data.ui = {});
        const now = Date.now();
        const minutes = Math.max(30, parseInt(this.data.settings.refreshMinutes, 10) || 1440);
        const start = Number(ui.refreshCycleStart) || 0;
        const open = !!ui.refreshCycleOpen && start > 0 && now - start <= minutes * 60000;
        if (!open) {
            ui.refreshCycleStart = now;
            ui.refreshCycleOpen = true;
            return now;
        }
        return start;
    }

    refreshScoped(silent) {
        this.refreshFeeds(silent, this.scopeFeedsForCurrent());
    }

    async refreshFeeds(silent, scope) {
        if (this.refreshing || this.disposed) {
            return;
        }
        const scoped = Array.isArray(scope);
        if (this.refreshing || this.disposed) {
            return;
        }
        // 只有针对当前源/文件夹的手动刷新会强制绕过退避，全局刷新也会跳过退避中的坏源
        const forceRetry = scoped;
        const feeds = (scoped ? scope : this.data.feeds).filter((f) => f.url);
        if (!feeds.length) {
            if (!silent) {
                showMessage(this.i18n.noFeedsToRefresh);
            }
            return;
        }
        // 排序：最久未更新的源先进车道（长刷新时新内容先上屏），失败源殿后不堵队头
        feeds.sort((a, b) => {
            const badA = (a.failCount || 0) > 0 || a.error ? 1 : 0;
            const badB = (b.failCount || 0) > 0 || b.error ? 1 : 0;
            return badA - badB || (a.lastFetched || 0) - (b.lastFetched || 0);
        });
        // 全量刷新沿用未完成的周期：本周期内已刷过的源不再重复请求
        const cycleStart = scoped ? 0 : this.refreshCycleInfo();
        // 每轮刷新一个编号：中止或新刷新会让旧编号失效，旧轮只负责把在飞结果落盘。
        const runId = this.refreshRunId = (this.refreshRunId || 0) + 1;
        const stale = () => runId !== this.refreshRunId;
        this.refreshing = true;
        this.refreshCancel = false;
        this.setRefreshBusy(true);
        if (!silent) {
            showMessage(this.i18n.fetching);
        }
        let failed = 0;
        let added = 0;
        let unchanged = 0;
        let skipped = 0;
        const total = feeds.length;
        let done = 0;
        let lastProgressAt = 0;
        const report = () => {
            done++;
            if (silent || this.disposed || stale()) {
                return;
            }
            const now = Date.now();
            if (now - lastProgressAt < 1000) {
                return;
            }
            lastProgressAt = now;
            showMessage(
                this.i18n.refreshingProgress.replace("{done}", String(done)).replace("{total}", String(total)),
                1200
            );
        };
        // 同一域名默认限 2 条车道；单源域名不受影响，不再额外等待随机抖动。
        const byHost = new Map();
        feeds.forEach((f) => {
            let host = String(f.url || "");
            try {
                host = new URL(f.url).hostname.toLowerCase();
            } catch (e) {
                // 非法地址自己单独一组，交给 fetchFeed 报错
            }
            if (!byHost.has(host)) {
                byHost.set(host, []);
            }
            byHost.get(host).push(f);
        });
        const lanes = [];
        byHost.forEach((group) => {
            const laneCount = Math.min(HOST_CONCURRENCY, group.length);
            for (let i = 0; i < laneCount; i++) {
                lanes.push({
                    index: i,
                    feeds: group.filter((_, idx) => idx % laneCount === i),
                });
            }
        });
        // 后台巡检少占一条并发车道，给用户的前台操作（抓正文/翻译）留余量；
        // 手动刷新用满全部车道
        const concurrency = Math.max(1, silent ? FETCH_CONCURRENCY - 1 : FETCH_CONCURRENCY);
        this.batchSave = true;
        try {
            await runPool(lanes, concurrency, async (lane) => {
            const group = lane.feeds;
            // 同域第 2 条车道错开一点起步，避免两条车道同时打到同一站点。
            if (lane.index > 0) {
                await sleep(lane.index * 120);
            }
            for (let gi = 0; gi < group.length; gi++) {
                const feed = group[gi];
                if (this.disposed || stale()) {
                    return;
                }
                // 本周期内已经成功刷过的源直接跳过；中止后继续刷新会从剩余源接着跑
                if (!forceRetry && cycleStart && (feed.lastFetched || 0) >= cycleStart) {
                    skipped++;
                    report();
                    continue;
                }
                // 上一轮中止时仍在飞的源交给旧请求完成，不再重复发一次请求
                if (!forceRetry && this.fetchingFeedIds.has(feed.id)) {
                    skipped++;
                    report();
                    continue;
                }
                // 还在退避期内的源直接跳过，不再占用并发车道
                if (!forceRetry && feed.nextRetryAt && feed.nextRetryAt > Date.now()) {
                    report();
                    continue;
                }
                // 后台巡检：按源自适应间隔过滤。更新很慢的源未到期就跳过，不发请求；
                // 手动刷新（silent=false）永远全量检查
                if (silent && !forceRetry) {
                    const interval = this.feedAdaptiveIntervalMs(feed);
                    if (interval && Date.now() - (feed.lastFetched || 0) < interval) {
                        skipped++;
                        report();
                        continue;
                    }
                }
                // 同一车道内相邻请求留一点间隔；单源域名不会产生额外等待。
                if (gi > 0) {
                    await sleep(60 + Math.floor(Math.random() * 80));
                    if (this.disposed || stale()) {
                        return;
                    }
                }
                this.fetchingFeedIds.add(feed.id);
                try {
                    // 自动/静默巡检只尝试一次；手动刷新保留重试，避免后台被超时源拖住。
                    const attempts = silent ? 1 : 2;
                    const res = await withRetry(() => this.fetchFeed(feed), attempts, stale);
                    if (res.notModified) {
                        feed.error = "";
                        feed.failCount = 0;
                        feed.nextRetryAt = 0;
                        feed.lastFetched = Date.now();
                        unchanged++;
                        report();
                        continue;
                    }
                    // 只有拿到新内容才需要把旧分片读进内存；304 完全不碰磁盘。
                    await this.ensureFeedLoaded(feed);
                    if (!feed._loaded) {
                        throw new Error("load");
                    }
                    const before = (feed.articles || []).length;
                    await this.mergeItems(feed, res.parsed.items);
                    added += Math.max(0, (feed.articles || []).length - before);
                    // 合并成功后才记录缓存头，避免加载/合并失败后下次拿到 304 丢数据。
                    if (res.etag) {
                        feed.etag = res.etag;
                    }
                    if (res.lastModified) {
                        feed.lastModified = res.lastModified;
                    }
                    if (!feed.title) {
                        feed.title = res.parsed.title || feed.url;
                    }
                    if (!feed.iconUrl && res.parsed.icon) {
                        feed.iconUrl = res.parsed.icon;
                    }
                    if (!feed.siteUrl && res.parsed.siteUrl) {
                        feed.siteUrl = res.parsed.siteUrl;
                    }
                    // 合并成功后才算本周期刷新完成，失败/中止的源下次继续
                    feed.error = "";
                    feed.failCount = 0;
                    feed.nextRetryAt = 0;
                    feed.lastFetched = Date.now();
                } catch (e) {
                    failed++;
                    feed.error = this.errorText(e);
                    const fails = (feed.failCount || 0) + 1;
                    feed.failCount = fails;
                    feed.nextRetryAt = Date.now() + this.feedBackoffMs(e, fails);
                } finally {
                    this.fetchingFeedIds.delete(feed.id);
                }
                report();
            }
            });
        } finally {
            // 无论正常结束、中止还是异常都恢复防抖写盘，脏数据由下面的统一落盘兜底
            this.batchSave = false;
        }
        if (!scoped && !stale()) {
            // 只有全量刷新才更新「上次全量拉取时间」，否则单个源的刷新会推迟后台巡检
            this.data.ui.lastRefreshAt = Date.now();
            // 本轮全量刷新正常结束，下一轮重新从头开始
            this.data.ui.refreshCycleOpen = false;
        }
        // 轮末一次性落盘（轮内 mergeItems 只置脏）；onunload 的 saveNow 也不受此影响
        await this.save();
        if (stale()) {
            return;
        }
        this.refreshCancel = false;
        this.refreshing = false;
        this.setRefreshBusy(false);
        // 时间戳变了，重新排下一次巡检
        if (!scoped) {
            this.scheduleNextRefresh();
        }
        if (this.rendered && !this.disposed) {
            this.render();
        }
        if (!silent && !this.disposed) {
            if (failed) {
                showMessage(this.i18n.fetchFailed + failed + " / " + feeds.length);
            } else if (added) {
                showMessage(this.i18n.fetchAdded.replace("{n}", String(added)));
            } else if (unchanged) {
                showMessage(this.i18n.fetchNothing);
            } else {
                showMessage(this.i18n.fetchDone);
            }
        }
    }
    async updateDocContent(docId, feed, article) {
        const markdown = await this.buildMarkdown(feed, article);
        try {
            const children = await apiPost("/api/block/getChildBlocks", {id: docId});
            if (children && children.code === 0 && Array.isArray(children.data)) {
                // 并发删除子块，长文档下比串行快一个数量级。
                await Promise.all(children.data.map((child) => (
                    child && child.id ? apiPost("/api/block/deleteBlock", {id: child.id}) : null
                )));
            }
            const resp = await apiPost("/api/block/appendBlock", {
                parentID: docId,
                dataType: "markdown",
                data: markdown,
            });
            return !!(resp && resp.code === 0);
        } catch (e) {
            return false;
        }
    }

    async docHasMark(docId) {
        try {
            const resp = await apiPost("/api/export/exportMdContent", {id: docId});
            const content = (resp && resp.code === 0 && resp.data) ? String(resp.data.content || "") : "";
            if (!content) {
                return true;
            }
            return /==[^=\n]+==/.test(content) || content.indexOf("data-type=\"mark\"") >= 0;
        } catch (e) {
            return true;
        }
    }

    async cleanReadDocs() {
        if (this.cleaning) {
            return;
        }
        // 清理已读文档需要完整文章列表，先把懒加载的源补齐
        await this.ensureFeedsLoaded(this.data.feeds);
        const candidates = [];
        this.data.feeds.forEach((feed) => {
            (feed.articles || []).forEach((article) => {
                if (article.docId && article.read && !article.starred) {
                    candidates.push({feed: feed, article: article});
                }
            });
        });
        if (!candidates.length) {
            showMessage(this.i18n.cleanNoCandidates);
            return;
        }
        const ok = await this.ask(this.i18n.cleanConfirm.replace("{n}", String(candidates.length)));
        if (!ok) {
            return;
        }
        this.cleaning = true;
        let removed = 0;
        let kept = 0;
        const touched = new Set();
        // 并发 3 检测，比逐篇串行快一个数量级。
        await runPool(candidates, 3, async (item) => {
            if (this.disposed) {
                return;
            }
            const hasMark = await this.docHasMark(item.article.docId);
            if (hasMark) {
                kept++;
                return;
            }
            try {
                const resp = await apiPost("/api/filetree/removeDocByID", {id: item.article.docId});
                if (resp && resp.code === 0) {
                    item.article.docId = "";
                    removed++;
                    touched.add(item.feed.id);
                }
            } catch (e) {
                // keep the article docId when deletion fails
            }
        });
        // 只动文档，不动正文缓存（正文缓存按分片保留策略在落盘时回收）
        touched.forEach((id) => this.dirtyItems.add(id));
        this.cleaning = false;
        await this.saveNow();
        if (this.rendered && !this.disposed) {
            this.render();
        }
        showMessage(this.i18n.cleanDone
            .replace("{n}", String(removed))
            .replace("{k}", String(kept)));
    }

    sqlLiteral(value) {
        return String(value == null ? "" : value).replace(/'/g, "''");
    }

    // 按文档 ID 取笔记本与人类可读路径；不存在或不是文档时返回 null。
    async getDocInfoById(id) {
        if (!isDocId(id)) {
            return null;
        }
        try {
            const resp = await apiPost("/api/query/sql", {
                stmt: "SELECT id, box, hpath, content FROM blocks WHERE id = '" +
                    this.sqlLiteral(id) + "' AND type = 'd' LIMIT 1",
            });
            if (!resp || resp.code !== 0 || !Array.isArray(resp.data) || !resp.data.length) {
                return null;
            }
            const row = resp.data[0];
            if (!row || !row.box || !row.hpath) {
                return null;
            }
            return {id: row.id || id, box: row.box, hpath: row.hpath, title: row.content || ""};
        } catch (e) {
            return null;
        }
    }

    // 解析「父文档」设置：支持文档 ID 或文档名称。
    // 返回 {box, hpath, id, title}；失败时返回 {error}。
    async resolveParentTarget() {
        const settings = this.data.settings || {};
        const typed = String(settings.rootTitle || "").trim();
        const refId = isDocId(settings.rootDocId) ? settings.rootDocId : (isDocId(typed) ? typed : "");
        if (refId) {
            const info = await this.getDocInfoById(refId);
            if (!info) {
                return {error: "rootDocMissing"};
            }
            const hpath = (info.hpath || "").replace(/\/+$/, "") || ("/" + safeName(info.title || "RSS"));
            return {id: info.id, box: info.box, hpath: hpath, title: info.title || typed};
        }
        const notebook = settings.notebook || "";
        if (!notebook) {
            return {error: "needNotebook"};
        }
        const title = typed || "RSS";
        return {id: "", box: notebook, hpath: "/" + safeName(title), title: title};
    }

    async findDocByGuid(guid, notebook) {
        if (!guid) {
            return "";
        }
        // 先查本地索引，命中就不跑全表 LIKE。
        if (this.docIndex && isDocId(this.docIndex[guid])) {
            return this.docIndex[guid];
        }
        const box = notebook || this.data.settings.notebook || "";
        if (!box) {
            return "";
        }
        try {
            // 单引号加倍 + LIKE 通配符转义，避免注入与误匹配。
            const like = String(guid).replace(/[\\%_]/g, (c) => "\\" + c).replace(/'/g, "''").replace(/"/g, "");
            const stmt = "SELECT id FROM blocks WHERE type = 'd' AND box = '" + this.sqlLiteral(box) +
                "' AND ial LIKE '%custom-rss-guid=\"" + like + "\"%' ESCAPE '\\' LIMIT 1";
            const resp = await apiPost("/api/query/sql", {stmt: stmt});
            if (resp && resp.code === 0 && Array.isArray(resp.data) && resp.data.length) {
                const hit = resp.data[0].id || "";
                if (isDocId(hit)) {
                    this.rememberDoc(guid, hit);
                }
                return hit;
            }
        } catch (e) {
            // sql may be unavailable in some environments
        }
        return "";
    }

    rememberDoc(guid, docId) {
        if (!guid || !isDocId(docId)) {
            return;
        }
        if (!this.docIndex) {
            this.docIndex = {};
        }
        if (this.docIndex[guid] === docId) {
            return;
        }
        this.docIndex[guid] = docId;
        this.dirtyDocIndex = true;
        this.save();
    }

    async setDocAttrs(docId, feed, article) {
        if (!docId) {
            return;
        }
        try {
            await apiPost("/api/attr/setBlockAttrs", {
                id: docId,
                attrs: {
                    "custom-rss-feed": feed.title || "",
                    "custom-rss-link": article.link || "",
                    "custom-rss-guid": article.guid || "",
                    "custom-rss-date": article.date ? new Date(article.date).toISOString() : "",
                },
            });
        } catch (e) {
            // attributes are best-effort
        }
    }

    async ensureDocEx(notebook, path, markdown) {
        const cacheKey = notebook + "|" + path;
        if (this.pathCache && this.pathCache.has(cacheKey)) {
            const cached = this.pathCache.get(cacheKey);
            if (isDocId(cached)) {
                return {id: cached, isNew: false};
            }
            this.pathCache.delete(cacheKey);
        }
        try {
            const found = await apiPost("/api/filetree/getIDsByHPath", {notebook: notebook, path: path});
            if (found && found.code === 0 && Array.isArray(found.data) && found.data.length) {
                const id = found.data[0];
                if (isDocId(id)) {
                    this.pathCache.set(cacheKey, id);
                    return {id: id, isNew: false};
                }
            }
        } catch (e) {
            // index may be unavailable, fall through to create
        }
        const resp = await apiPost("/api/filetree/createDocWithMd", {
            notebook: notebook,
            path: path,
            markdown: markdown || "",
        });
        if (!resp || resp.code !== 0 || !isDocId(resp.data)) {
            throw new Error((resp && resp.msg) || "createDoc");
        }
        this.pathCache.set(cacheKey, resp.data);
        return {id: resp.data, isNew: true};
    }

    async ensureDoc(notebook, path, markdown) {
        const res = await this.ensureDocEx(notebook, path, markdown);
        return res.id;
    }

    clearPathCache() {
        if (this.pathCache) {
            this.pathCache.clear();
        }
    }

    async buildMarkdown(feed, article) {
        // 源开了「自动抓取全文」：真正要存成文档时才补正文（每篇只抓一次）
        if (feed && article && feed.autoFullText && article.link) {
            await this.ensureFullText(feed, article);
        }
        const contentMap = await this.ensureContentFor(feed, article);
        let html = contentMap[article.guid] || "";
        // 稍后读（含滴答导入）只有链接、没有正文副本时，按需抓取一次。
        if (!html && article.link && !article.hasContent) {
            html = await this.fetchHtmlSafe(article.link);
            if (html) {
                const month = this.contentMonthOfArticle(article);
                contentMap[article.guid] = html;
                this.contentMonthOf.get(feed.id).set(article.guid, month);
                this.markContentDirty(feed, month);
                article.hasContent = true;
                article.bodyPruned = false;
                this.dirtyItems.add(feed.id);
                this.plainCache.delete(feed.id + " " + article.guid);
            }
        }
        return this.articleMarkdown(feed, article, html);
    }

    // 链接菜单里的「添加到稍后读」：先立即入库，再后台补正文，不让用户等抓取
    async addLaterByUrl(url, title) {
        const href = this.normalizeLaterUrl(url);
        if (!href) {
            showMessage(this.i18n.invalidUrl);
            return;
        }
        const later = this.ensureLaterFeed();
        if ((later.articles || []).some((a) => a.guid === href)) {
            showMessage(this.i18n.laterExists);
            return;
        }
        const article = {
            id: uid(),
            guid: href,
            title: (title || "").trim() || href,
            link: href,
            date: Date.now(),
            summary: "",
            read: false,
            starred: false,
            docId: "",
            hasContent: false,
            author: "",
            site: "",
            excerpt: "",
            image: "",
            sourceId: "",
            audio: "",
            audioType: "",
            video: "",
            videoType: "",
        };
        later.articles.unshift(article);
        this.dirtyItems.add(LATER_ID);
        await this.save();
        this.render();
        showMessage(this.i18n.laterAdded);
        // 把锚文本传下去：它只是占位标题，抓到网页标题后要替换掉
        this.fillLaterContent(article, later, (title || "").trim()).catch(() => undefined);
    }

    // 后台补正文：抓不到就保留纯链接，不影响已入库的条目
    async fillLaterContent(article, later, placeholderTitle) {
        try {
            const res = await withRetry(() => proxyFetch(article.link, []), 2);
            if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
                return;
            }
            const extracted = await this.extractReadable(res.body, article.link);
            const html = (extracted && extracted.content) || "";
            if (!html) {
                return;
            }
            const store = await this.ensureContentFor(later, article);
            const month = this.contentMonthOfArticle(article);
            store[article.guid] = html;
            this.contentMonthOf.get(later.id).set(article.guid, month);
            this.markContentDirty(later, month);
            article.hasContent = true;
            article.summary = plain(html).slice(0, 300);
            // 标题：锚文本 / 链接本身都是占位，抓到真实标题就覆盖
            const betterTitle = (extracted && extracted.title) || this.extractTitle(res.body) || "";
            const placeholder = String(placeholderTitle || "").trim();
            if (betterTitle && (!article.title || article.title === article.link ||
                (placeholder && article.title === placeholder))) {
                article.title = betterTitle;
            }
            article.author = article.author || (extracted && extracted.byline) || "";
            article.site = article.site || (extracted && extracted.siteName) || "";
            article.excerpt = article.excerpt || (extracted && extracted.excerpt) || "";
            this.dirtyItems.add(LATER_ID);
            this.plainCache.delete(later.id + " " + article.guid);
            await this.save();
            this.render();
        } catch (e) {
            // 静默失败：条目已在稍后读里，用户可直接打开原文
        }
    }

    setupLinkMenu() {
        if (this.linkMenuHandler) {
            return;
        }
        // 官方事件：菜单项会出现在链接菜单的「插件」分组里。
        this.linkMenuHandler = (ev) => {
            if (this.disposed) {
                return;
            }
            const detail = ev && ev.detail ? ev.detail : ev;
            if (!detail || !detail.menu || typeof detail.menu.addItem !== "function") {
                return;
            }
            const linkEl = detail.element;
            if (!linkEl || typeof linkEl.getAttribute !== "function") {
                return;
            }
            const href = this.linkHref(linkEl);
            if (!href) {
                return;
            }
            const docId = this.getDocIdFromLink(linkEl, detail.protyle);
            detail.menu.addItem({
                icon: "iconDownload",
                label: this.i18n.linkFetch,
                click: () => this.fetchLinkAsChildDoc(href, docId),
            });
            const linkText = (typeof linkEl.textContent === "string" ? linkEl.textContent : "").trim();
            detail.menu.addItem({
                icon: "iconBookmark",
                label: this.i18n.addLater,
                click: () => {
                    this.addLaterByUrl(href, linkText && linkText !== href ? linkText : "").catch(() => undefined);
                },
            });
        };
        this.eventBus.on("open-menu-link", this.linkMenuHandler);
    }

    linkHref(linkEl) {
        const href = linkEl.getAttribute("data-href") || linkEl.getAttribute("href") || "";
        return /^https?:\/\//i.test(href) ? href : "";
    }

    getDocIdFromLink(linkEl, protyle) {
        try {
            const scope = linkEl.closest(".protyle");
            const bgEl = (protyle && protyle.background && protyle.background.element) ||
                (scope ? scope.querySelector(".protyle-background[data-node-id]") : null);
            if (bgEl && typeof bgEl.getAttribute === "function") {
                return bgEl.getAttribute("data-node-id") || "";
            }
        } catch (e) {
            // ignore
        }
        return "";
    }

    async docBoxAndPath(docId) {
        if (docId) {
            try {
                const resp = await apiPost("/api/query/sql", {
                    stmt: "SELECT box, hpath FROM blocks WHERE id = '" + this.sqlLiteral(docId) + "' LIMIT 1",
                });
                if (resp && resp.code === 0 && Array.isArray(resp.data) && resp.data.length) {
                    return {box: resp.data[0].box || "", hpath: resp.data[0].hpath || ""};
                }
            } catch (e) {
                // sql 不可用时走设置兜底
            }
        }
        const parent = await this.resolveParentTarget();
        if (!parent || parent.error) {
            return null;
        }
        return {box: parent.box, hpath: parent.hpath};
    }

    async fetchLinkPage(url) {
        try {
            const res = await withRetry(() => proxyFetch(url, []), 2);
            if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
                return {html: "", title: ""};
            }
            const extracted = await this.extractReadable(res.body, url);
            const html = (extracted && extracted.content) || "";
            const title = (extracted && extracted.title) || this.extractTitle(res.body) || "";
            if (!html || plain(html).length < 80) {
                return {html: "", title: title};
            }
            return {html: html, title: title};
        } catch (e) {
            return {html: "", title: ""};
        }
    }

    async fetchLinkAsChildDoc(url, docId) {
        if (this.linkSaving) {
            showMessage(this.i18n.saving);
            return;
        }
        this.linkSaving = true;
        showMessage(this.i18n.fetching);
        try {
            const info = await this.docBoxAndPath(docId);
            if (!info || !info.box) {
                showMessage(this.i18n.linkNeedDoc);
                return;
            }
            const page = await this.fetchLinkPage(url);
            if (!page.html) {
                showMessage(this.i18n.linkFetchEmpty);
                return;
            }
            let host = "";
            try {
                host = new URL(url).hostname.replace(/^www\./, "");
            } catch (e) {
                host = "";
            }
            const title = safeName(page.title || host || url);
            const md = this.articleMarkdown({title: host}, {
                title: title,
                link: url,
                summary: "",
                date: Date.now(),
                audio: "",
                video: "",
                guid: url,
            }, page.html);
            const parentPath = (info.hpath || "").replace(/\/+$/, "");
            const newId = await this.ensureDoc(info.box, parentPath + "/" + title, md);
            showMessage(this.i18n.linkFetchDone);
            this.openDoc(newId);
        } catch (e) {
            showMessage(this.i18n.saveFailed + (e && e.message ? e.message : ""));
        }
        this.linkSaving = false;
    }

    // 抓取网页并抽取正文；任何失败都返回空串，不阻断保存流程。
    async fetchHtmlSafe(url) {
        try {
            const res = await withRetry(() => proxyFetch(url, []), 2);
            if (!res || (res.status && (res.status < 200 || res.status >= 300))) {
                return "";
            }
            const extracted = await this.extractReadable(res.body, url);
            const html = (extracted && extracted.content) || "";
            if (!html || plain(html).length < 80) {
                return "";
            }
            return html;
        } catch (e) {
            return "";
        }
    }

    // ---------- 正文缓存：按月分片，按需载入 ----------
    ensureContentMaps(feedId) {
        if (!this.contents[feedId]) {
            this.contents[feedId] = {};
        }
        if (!this.contentsMonths.has(feedId)) {
            this.contentsMonths.set(feedId, new Set());
        }
        if (!this.contentMonthOf.has(feedId)) {
            this.contentMonthOf.set(feedId, new Map());
        }
    }

    contentMonthOfArticle(article) {
        // 已按 100 条分片加载/保存过的文章，正文与文章同分片；
        // 新文章先挂到最新分片键，落盘时再按实际位置重映射
        if (article && isChunkShard(article._shardKey)) {
            return article._shardKey;
        }
        return shardKey(0);
    }

    // 只读取指定月份的分片，已经在内存里的月份跳过
    async ensureContentMonths(feed, months) {
        this.ensureContentMaps(feed.id);
        const loaded = this.contentsMonths.get(feed.id);
        const monthOf = this.contentMonthOf.get(feed.id);
        const store = this.contents[feed.id];
        const wanted = Array.from(new Set((months || []).filter(Boolean))).filter((m) => !loaded.has(m));
        if (wanted.length) {
            const shardData = await Promise.all(wanted.map((m) =>
                this.loadData(contentsShardFile(feed.id, m)).catch(() => null)));
            wanted.forEach((m, i) => {
                loaded.add(m);
                const data = shardData[i];
                if (data && data.items && typeof data.items === "object") {
                    Object.keys(data.items).forEach((guid) => {
                        store[guid] = data.items[guid];
                        monthOf.set(guid, m);
                    });
                }
            });
        }
        this.contentTouch.set(feed.id, Date.now());
        return store;
    }

    async ensureContentFor(feed, article) {
        const month = this.contentMonthOfArticle(article);
        const store = await this.ensureContentMonths(feed, [month]);
        // 旧版本可能把这篇正文写进了别的月份分片：仅在这种少见情况下兜底全量读一次
        if (article && article.guid && store[article.guid] === undefined && article.hasContent &&
            Array.isArray(feed.contentShards) && feed.contentShards.length > 1) {
            return this.loadContents(feed);
        }
        return store;
    }

    markContentDirty(feed, month) {
        this.dirtyContents.add(feed.id);
        this.dirtyContentMonths.add(feed.id + "@" + month);
    }

    // 内存里最多保留 3 个源的正文；预览中的、还有脏数据的、5 分钟内访问过的不卸载
    unloadIdleContents(maxKeep) {
        if (!this.contents || this.disposed || this.refreshing) {
            return;
        }
        const keepMax = maxKeep || 3;
        const ids = Object.keys(this.contents);
        let total = ids.length;
        if (total <= keepMax) {
            return;
        }
        const now = Date.now();
        ids.sort((a, b) => (this.contentTouch.get(a) || 0) - (this.contentTouch.get(b) || 0));
        for (let i = 0; i < ids.length && total > keepMax; i++) {
            const id = ids[i];
            if (this.contentsPinned.has(id) || this.dirtyContents.has(id)) {
                continue;
            }
            // 刚访问过的源可能还有未完成的异步任务握着它的引用，先不卸载
            if (now - (this.contentTouch.get(id) || 0) < 5 * 60 * 1000) {
                continue;
            }
            delete this.contents[id];
            this.contentsMonths.delete(id);
            this.contentMonthOf.delete(id);
            this.contentTouch.delete(id);
            total--;
        }
    }

    // 全量载入：只给清理/迁移这类确实要扫描整源正文的流程用
    async loadContents(feed) {
        this.ensureContentMaps(feed.id);
        const months = Array.isArray(feed.contentShards) ? feed.contentShards.slice() : [];
        await this.ensureContentMonths(feed, months);
        const loaded = this.contentsMonths.get(feed.id);
        const monthOf = this.contentMonthOf.get(feed.id);
        const store = this.contents[feed.id];
        // 旧版整源单文件：没有分片、或上次迁移没写完时才读；读完打标记，下次保存拆分并删除
        const legacy = (!months.length || feed.legacyContents === true)
            ? await this.loadData(contentsFile(feed.id)).catch(() => null)
            : null;
        if (legacy && legacy.items && typeof legacy.items === "object") {
            const month = monthKey(Date.now());
            Object.keys(legacy.items).forEach((guid) => {
                if (store[guid] === undefined) {
                    store[guid] = legacy.items[guid];
                    monthOf.set(guid, month);
                }
            });
            loaded.add(month);
            this.markContentDirty(feed, month);
            feed.legacyContents = true;
        }
        this.contentTouch.set(feed.id, Date.now());
        return store;
    }

    // 删除一个源的全部正文文件（旧版单文件 + 全部分片）
    removeContentsFiles(feed) {
        if (!feed) {
            return;
        }
        const months = Array.isArray(feed.contentShards) ? feed.contentShards : [];
        months.forEach((m) => this.queueRemove(contentsShardFile(feed.id, m)));
        this.queueRemove(contentsFile(feed.id));
    }

    applyTemplateFilter(value, spec) {
        const idx = String(spec).indexOf(":");
        const name = (idx >= 0 ? spec.slice(0, idx) : spec).trim();
        let arg = idx >= 0 ? spec.slice(idx + 1).trim() : "";
        if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
            arg = arg.slice(1, -1);
        }
        const str = value == null ? "" : String(value);
        if (name === "blockquote") {
            return str.split("\n").map((line) => "> " + line).join("\n");
        }
        if (name === "upper") {
            return str.toUpperCase();
        }
        if (name === "lower") {
            return str.toLowerCase();
        }
        if (name === "trim") {
            return str.trim();
        }
        if (name === "truncate") {
            const n = parseInt(arg, 10) || 100;
            return str.length > n ? str.slice(0, n) + "…" : str;
        }
        if (name === "default") {
            return str.trim() ? str : arg;
        }
        if (name === "replace") {
            const pair = arg.split(",");
            if (pair.length >= 2) {
                return str.split(pair[0]).join(pair[1]);
            }
            return str;
        }
        return str;
    }

    renderTemplate(template, feed, article, body) {
        const vars = {
            title: article.title || "",
            feed: feed.title || "",
            date: article.date ? fmtDate(article.date) : "",
            link: article.link || "",
            summary: article.summary || "",
            content: body || "",
            author: article.author || "",
            site: article.site || "",
            excerpt: article.excerpt || article.summary || "",
            guid: article.guid || "",
        };
        let out = String(template || "");
        out = out.replace(/\{\{([^{}]+)\}\}/g, (match, expr) => {
            const segments = expr.split("|").map((s) => s.trim()).filter(Boolean);
            if (!segments.length) {
                return "";
            }
            const key = segments.shift();
            let value = vars[key] != null ? vars[key] : "";
            segments.forEach((spec) => {
                value = this.applyTemplateFilter(value, spec);
            });
            return value;
        });
        return out;
    }

    embedUrlFor(link) {
        if (!link) {
            return "";
        }
        try {
            const u = new URL(link);
            const host = u.hostname.replace(/^www\./, "");
            if (host === "youtube.com" || host === "m.youtube.com" || host === "youtube-nocookie.com") {
                const v = u.searchParams.get("v");
                if (v) {
                    return "https://www.youtube.com/embed/" + v;
                }
                const m = u.pathname.match(/\/embed\/([\w-]+)/);
                if (m) {
                    return "https://www.youtube.com/embed/" + m[1];
                }
            }
            if (host === "youtu.be") {
                const id = u.pathname.replace(/^\//, "").split("/")[0];
                if (id) {
                    return "https://www.youtube.com/embed/" + id;
                }
            }
            if (host.indexOf("bilibili.com") >= 0) {
                const m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+)/);
                if (m) {
                    return "https://player.bilibili.com/player.html?bvid=" + m[1] + "&autoplay=0";
                }
            }
        } catch (e) {
            return "";
        }
        return "";
    }

    articleMarkdown(feed, article, html, mdBody) {
        let body = mdBody || "";
        if (!body && html) {
            // 入库前同样过一遍轻量净化：笔记里也不应该带脚本/事件属性
            body = html2md(this.sanitizedContent(feed && feed.id ? feed.id : "", article && article.guid ? article.guid : "", html));
        }
        if (!body && article.summary) {
            body = article.summary;
        }
        if (!body && article.link) {
            body = article.link;
        }
        let template = this.data.settings.template;
        if (!template || !String(template).trim()) {
            template = DEFAULT_TEMPLATE;
        }
        // 音视频放在正文之前：用占位符渲染模版，切出「头部 → 媒体 → 正文 → 尾部」
        const MEDIA_MARK = "\u0000rss-media-mark\u0000";
        const hasContentSlot = /\{\{\s*content\b/.test(template);
        const mediaParts = [];
        const audioSrc = normalizeMediaUrl(article.audio);
        if (audioSrc) {
            mediaParts.push('<div>\n<audio controls preload="none" src="' + audioSrc + '"></audio>\n</div>');
        }
        const videoSrc = normalizeMediaUrl(article.video);
        if (videoSrc) {
            mediaParts.push('<div>\n<video controls preload="none" playsinline style="width:100%;max-width:720px" src="' + videoSrc + '"></video>\n</div>');
        }
        if (!article.video && this.data.settings.embedVideo !== false) {
            const embed = this.embedUrlFor(article.link);
            if (embed) {
                mediaParts.push('<div>\n<iframe src="' + embed +
                    '" style="width:100%;aspect-ratio:16/9;border:0" allowfullscreen loading="lazy"></iframe>\n</div>');
            }
        }
        const media = mediaParts.join("\n\n");
        if (hasContentSlot) {
            const rendered = this.renderTemplate(template, feed, article, MEDIA_MARK);
            const at = rendered.indexOf(MEDIA_MARK);
            if (at >= 0) {
                const head = rendered.slice(0, at).trim();
                const tail = rendered.slice(at + MEDIA_MARK.length).trim();
                return [head, media, body, tail].filter(Boolean).join("\n\n");
            }
            // 内容槽被过滤器改写（如 truncate）导致占位符失效时，退回「媒体跟在文末」
            return [rendered.trim(), media].filter(Boolean).join("\n\n");
        }
        const rendered = this.renderTemplate(template, feed, article, body).trim();
        return [rendered, media].filter(Boolean).join("\n\n");
    }

    openDoc(id) {
        if (!id) {
            return;
        }
        let frontend = "";
        try {
            frontend = typeof siyuan.getFrontend === "function" ? siyuan.getFrontend() : "";
        } catch (e) {
            frontend = "";
        }
        const mobile = frontend === "mobile" || frontend === "browser-mobile" ||
            document.body.classList.contains("body--mobile");
        try {
            if (mobile && typeof siyuan.openMobileFileById === "function") {
                siyuan.openMobileFileById(this.app, id);
                return;
            }
        } catch (e) {
            // fall through to the desktop path
        }
        try {
            if (typeof siyuan.openTab === "function") {
                // 不做 zoomIn、不附加 action，避免打开时自动定位到首个块。
                siyuan.openTab({app: this.app, doc: {id: id}});
                return;
            }
        } catch (e) {
            // fall through to the link fallback
        }
        showMessage("siyuan://blocks/" + id);
    }

    async openArticle(id) {
        const hit = this.findArticle(id);
        if (!hit) {
            return;
        }
        const feed = hit.feed;
        const article = hit.article;
        // 记录最后访问时间（内存 LRU 卸载用）
        article.lastSeen = Date.now();
        this.dirtyItems.add(feed.id);
        if (!article.read) {
            article.read = true;
            this.render();
        }
        this.save();
        if (article.docId) {
            if (this.data.settings.openAfterSave !== false) {
                this.openDoc(article.docId);
            }
            return;
        }
        const parent = await this.resolveParentTarget();
        if (parent.error) {
            showMessage(parent.error === "needNotebook" ? this.i18n.needNotebook : this.i18n.settingRootDocMissing);
            return;
        }
        const notebook = parent.box;
        if (this.savingIds.has(article.id)) {
            showMessage(this.i18n.saving);
            return;
        }
        this.savingIds.add(article.id);
        if (!article.docId) {
            const existing = await this.findDocByGuid(article.guid, notebook);
            if (existing) {
                article.docId = existing;
                this.dirtyItems.add(feed.id);
                await this.save();
                this.render();
                showMessage(this.i18n.dupOpened);
                if (this.data.settings.openAfterSave !== false) {
                    this.openDoc(existing);
                }
                // 提前返回必须释放并发锁，否则该文章之后无法再被打开。
                this.savingIds.delete(article.id);
                return;
            }
        }
        showMessage(this.i18n.saving);
        try {
            const feedTitle = safeName(feed.title || "feed");
            const rootPath = parent.hpath;
            // 名称模式需要确保父文档存在；ID 模式下父文档本身已存在
            if (!parent.id) {
                await this.ensureDoc(notebook, rootPath, "");
            }
            const feedPath = rootPath + "/" + feedTitle;
            await this.ensureDoc(notebook, feedPath, "");
            const docPath = feedPath + "/" + safeName(article.title || "article");
            const markdown = await this.buildMarkdown(feed, article);
            const created = await this.ensureDocEx(notebook, docPath, markdown);
            const docId = created.id;
            // 复用已有文档时不再覆盖它已有的 custom-rss-* 属性。
            if (created.isNew) {
                await this.setDocAttrs(docId, feed, article);
            }
            article.docId = docId;
            this.rememberDoc(article.guid, docId);
            await this.saveNow();
            if (this.rendered && !this.disposed) {
                this.render();
            }
            showMessage(this.i18n.saved);
            if (this.data.settings.openAfterSave !== false) {
                this.openDoc(docId);
            }
        } catch (e) {
            showMessage(this.i18n.saveFailed + (e && e.message ? e.message : ""));
        }
        this.savingIds.delete(article.id);
    }
}

module.exports = RssReader;

