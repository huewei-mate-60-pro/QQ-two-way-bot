// 屏蔽词 / 广告 / 链接过滤：命中即封禁或扣留。
import { parseKeywords } from './config.js';

// 常用繁转简（只收广告/屏蔽词里高频字，够用即可，不求全表）
const TRAD = {
  '廣': '广', '銷': '销', '賣': '卖', '買': '买', '錢': '钱', '賺': '赚', '優': '优', '惠': '惠',
  '穩': '稳', '運': '运', '營': '营', '務': '务', '聯': '联', '繫': '系', '號': '号', '碼': '码',
  '費': '费', '免': '免', '領': '领', '獎': '奖', '紅': '红', '包': '包', '群': '群', '組': '组',
  '頻': '频', '道': '道', '鏈': '链', '接': '接', '點': '点', '擊': '击', '進': '进', '來': '来',
  '這': '这', '裡': '里', '麼': '么', '個': '个', '們': '们', '為': '为', '與': '与', '對': '对',
  '時': '时', '間': '间', '線': '线', '上': '上', '專': '专', '業': '业', '團': '团', '隊': '队',
  '資': '资', '源': '源', '項': '项', '目': '目', '獲': '获', '利': '利', '潤': '润', '貸': '贷',
  '賬': '账', '戶': '户', '銀': '银', '轉': '转', '帳': '账', '匯': '汇', '兌': '兑', '換': '换',
  '幣': '币', '價': '价', '格': '格', '低': '低', '高': '高', '效': '效', '快': '快', '速': '速',
  '私': '私', '聊': '聊', '加': '加', '微': '微', '信': '信', '電': '电', '話': '话', '詢': '询',
  '詳': '详', '情': '情', '歡': '欢', '迎': '迎', '詢問': '询问', '顧': '顾', '客': '客', '選': '选',
  '擇': '择', '萬': '万', '億': '亿', '臺': '台', '灣': '湾', '國': '国', '際': '际', '全': '全',
  '網': '网', '頁': '页', '站': '站', '址': '址', '登': '登', '錄': '录', '註': '注', '冊': '册',
  '驗': '验', '證': '证', '碼號': '码号', '開': '开', '關': '关', '閉': '闭', '發': '发', '送': '送',
  '收': '收', '付': '付', '充': '充', '值': '值', '提': '提', '現': '现', '結': '结', '算': '算',
  '日': '日', '量': '量', '流': '流', '水': '水', '跑': '跑', '刷': '刷', '單': '单', '兼': '兼',
  '職': '职', '結算': '结算', '返': '返', '傭': '佣', '金': '金', '薪': '薪', '資薪': '资薪',
  '黃': '黄', '賭': '赌', '場': '场', '約': '约', '圍': '围', '樓': '楼', '鳳': '凤', '賽': '赛',
  '車': '车', '飛': '飞', '罌': '罂', '鴉': '鸦', '藥': '药', '壯': '壮', '陽': '阳', '偉': '伟',
  '搖': '摇', '頭': '头', '視': '视', '樂': '乐', '慶': '庆', '廟': '庙', '會': '会', '員': '员',
  '門': '门', '問': '问', '題': '题', '實': '实', '還': '还', '過': '过', '遠': '远', '達': '达',
  '邊': '边', '邏': '逻', '輯': '辑', '訊': '讯', '傳': '传', '統': '统', '計': '计', '設': '设',
  '備': '备', '產': '产', '雙': '双', '隻': '只', '條': '条', '觸': '触', '贏': '赢', '輸': '输',
  '賠': '赔', '償': '偿', '債': '债', '儲': '储', '漲': '涨', '盤': '盘', '縱': '纵', '內': '内',
  '說': '说', '語': '语', '讀': '读', '寫': '写', '聽': '听', '見': '见', '觀': '观',
  '愛': '爱', '討': '讨', '厭': '厌', '難': '难', '簡': '简', '複': '复', '雜': '杂', '決': '决',
  '認': '认', '記': '记', '應': '应', '該': '该', '夠': '够', '係': '系', '導': '导', '覽': '览',
  '尋': '寻', '幫': '帮', '處': '处', '辦': '办', '規': '规', '則': '则', '協': '协', '議': '议',
  '隱': '隐', '權': '权', '義': '义', '責': '责', '風': '风', '險': '险', '護': '护', '檢': '检',
  '測': '测', '試': '试', '審': '审', '絕': '绝', '訪': '访', '詞': '词', '敗': '败', '數': '数',
  '刪': '删', '復': '复', '覽覽': '览',
};

// 西里尔/希腊同形字折成拉丁字母（guаnggаo 里的 а 是西里尔字母，也要命中拼音）
const HOMOGLYPH = { 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'һ': 'h', 'к': 'k', 'м': 'm', 'н': 'h', 'т': 't', 'в': 'b', 'А': 'A', 'В': 'B', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'С': 'C', 'Т': 'T', 'Х': 'X', 'α': 'a', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'χ': 'x', 'υ': 'y', 'ν': 'v', 'κ': 'k' };

export function normalizeText(text) {
  let s = String(text || '').normalize('NFKC'); // 全角折叠
  s = s.replace(/[​-‍﻿⁠\uFE00-\uFE0F]/g, ''); // 零宽/变体选择符
  s = s.replace(/[\u{E0100}-\u{E01EF}]/gu, '');
  s = s.normalize('NFD').replace(/\p{M}/gu, ''); // 去声调/重音/键帽组合符：t.mé、1️⃣ 也认
  s = [...s].map((c) => TRAD[c] || HOMOGLYPH[c] || c).join('');
  return s;
}

function squash(text) {
  // 只留字母/数字：标点、空白、emoji、符号夹字（购💰买、广©告）也能命中；
  // NFD 去声调组合标记，guǎnggào 也能命中拼音 guanggao
  return normalizeText(text).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

// 拼音匹配：屏蔽词转拼音后也在清洗文本里找（guanggao 命中 广告）
const PINYIN = {租:'zu',赁:'lin',群:'qun',发:'fa',广:'guang',告:'gao',自:'zi',动:'dong',核:'he',心:'xin',业:'ye',务:'wu',能:'neng',量:'liang',流:'liu',竞:'jing',争:'zheng',全:'quan',手:'shou',批:'pi',免:'mian',费:'fei',转:'zhuan',账:'zhang',引:'yin',频:'pin',道:'dao',省:'sheng',效:'xiao',同:'tong',行:'hang',国:'guo',凤:'feng',楼:'lou',老:'lao',师:'shi',更:'geng',新:'xin',每:'mei',天:'tian',组:'zu',小:'xiao',程:'cheng',序:'xu',打:'da',扰:'rao',大:'da',额:'e',千:'qian',万:'wan',奖:'jiang',池:'chi',无:'wu',忧:'you',钱:'qian',私:'si',聊:'liao',球:'qiu',批:'pi',买:'mai',号:'hao',低:'di',价:'jia',营:'ying',销:'xiao',会:'hui',员:'yuan',活:'huo',看:'kan',片:'pian',机:'ji',场:'chang',稳:'wen',定:'ding',速:'su',收:'shou',藏:'cang',一:'yi',下:'xia',板:'ban',资:'zi',源:'yuan',极:'ji',搜:'sou',管:'guan',拉:'la',技:'ji',术:'shu',蚂:'ma',蚁:'yi',先:'xian',到:'dao',得:'de',最:'zui',运:'yun',代:'dai',付:'fu',时:'shi',高:'gao'};
// 黄赌毒强词的拼音（混写匹配用：色qing、赌bo、du博）
Object.assign(PINYIN, {色:'se',情:'qing',黄:'huang',片:'pian',成:'cheng',人:'ren',视:'shi',直:'zhi',播:'bo',裸:'luo',聊:'liao',约:'yue',炮:'pao',嫖:'piao',娼:'chang',卖:'mai',淫:'yin',援:'yuan',交:'jiao',夜:'ye',同:'tong',城:'cheng',上:'shang',门:'men',服:'fu',特:'te',殊:'shu',嫩:'nen',模:'mo',外:'wai',围:'wei',包:'bao',赌:'du',博:'bo',球:'qiu',马:'ma',百:'bai',家:'jia',乐:'le',老:'lao',虎:'hu',轮:'lun',盘:'pan',扑:'pu',克:'ke',王:'wang',德:'de',州:'zhou',棋:'qi',牌:'pai',彩:'cai',票:'piao',时:'shi',六:'liu',合:'he',快:'kuai',三:'san',北:'bei',京:'jing',赛:'sai',车:'che',幸:'xing',运:'yun',飞:'fei',艇:'ting',毒:'du',品:'pin',冰:'bing',海:'hai',洛:'luo',因:'yin',大:'da',麻:'ma',摇:'yao',头:'tou',丸:'wan',粉:'fen',罂:'ying',粟:'su',鸦:'ya',药:'yao',春:'chun',壮:'zhuang',阳:'yang',伟:'wei',哥:'ge',收:'shou',日:'ri',量:'liang',跑:'pao',刷:'shua',单:'dan',兼:'jian',职:'zhi',结:'jie',稳:'wen',躺:'tang',洗:'xi',钱:'qian',分:'fen',四:'si',方:'fang',支:'zhi',通:'tong',道:'dao',桑:'sang',拿:'na',浴:'yu',中:'zhong',莞:'guan',式:'shi',出:'chu',台:'tai',楼:'lou',凤:'feng',台:'tai',古:'gu',卡:'ka',芬:'fen',太:'tai',尼:'ni',迷:'mi',赚:'zhuan',洗:'xi'});
function toPinyin(w) {
  let out = '';
  for (const c of w) { if (PINYIN[c]) out += PINYIN[c]; else if (/[a-z0-9]/.test(c)) out += c; else return null; }
  // 全拼音子串至少 5 字母：mayi/sudu 这类 4 字母会误伤英文（may i / damage 里的 dama），
  // 混写形（蚂yi、速du）仍由下面的混写正则抓。
  return out.length >= 5 ? out : null;
}
// leet 折叠副本：s3qing、gu4nggao、d4m4 也算拼音形
function leetFold(flat) {
  return flat.replace(/[013457]/g, (d) => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' })[d]);
}
// 夹字/混写正则：每个字可写汉字或拼音（广gao、guang告、色qing），字间可夹少量字母数字。
// 末尾拼音形后不跟拉丁字母，免得「大market」被当成大麻、may i ask 被当成蚂蚁。
const reCache = new Map();
function mixedRegex(w) {
  if (reCache.has(w)) return reCache.get(w);
  const escRe = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const chars = [...w];
  const parts = chars.map((c, i) => {
    if (!PINYIN[c]) return escRe(c);
    // 尾字拼音形后不跟拉丁字母（大market 不是大麻）；汉字形不受限（广x告abc 仍命中）
    return i === chars.length - 1 ? `(?:${escRe(c)}|${PINYIN[c]}(?![a-z]))` : `(?:${escRe(c)}|${PINYIN[c]})`;
  });
  const re = new RegExp(parts.join('[a-z0-9]{0,6}'));
  if (reCache.size > 1000) reCache.clear();
  reCache.set(w, re);
  return re;
}
// 链接 / 联系方式：返回命中的类型，没命中 null。
// @用户名和 t.me 类在 matchBlocked 里直接封禁；这里的其余类型供新访客扣留。
export function matchLinkContact(text) {
  // 去掉点号两边空格/中文句号/中点：t . me、example 。 com、t·me 也算链接；
  // t[.]me、example(.)com 括号点、example,com 逗号点、name @ gmail . com 空格邮箱同样算
  const raw = normalizeText(text)
    .replace(/[\[(\{<]\s*(?:\.|。|·|・|•|‧|։|۔|dot|点)\s*[\])\}>]/gi, '.')
    .replace(/[\[(\{<]\s*(?:at|艾特)\s*[\])\}>]/gi, '@')
    .replace(/([a-z0-9])\s*点\s*(?=[a-z]{2,})/gi, '$1.') // t点me、example点com
    .replace(/[。·・•‧։۔]/g, '.')
    .replace(/([a-z0-9])[,，](?=(?:com|net|org|me|cc|io|xyz|top|vip|info|site|online|live|app|link|click|bet|co|us|uk|cn|tw|hk)\b)/gi, '$1.')
    .replace(/\s*\.\s*/g, '.')
    .replace(/\s*@\s*/g, '@');
  if (!raw.trim()) return null;
  if (/\b(?:t\.me|telegram\.me|telegram\.dog)(?![a-z0-9])/i.test(raw) || /(?:tg|telegram):\/\//i.test(raw)) return '群组链接';
  if (/\bwa\.me(?![a-z0-9])/i.test(raw)) return 'WhatsApp链接';
  if (/\b(?:https?:\/\/|www\.)[^\s]+/i.test(raw)) return '链接'; // 带协议/www 的域名不论后缀都算链接
  if (/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s]+/i.test(raw) || /\b(?:mailto|tel):[^\s]+/i.test(raw)) return '链接'; // tg://resolve 等任意协议链接
  if (/\b[^\s@]+@[^\s@]+\.[a-z]{2,}\b/i.test(raw)) return '邮箱';
  if (/\b(?:bit\.ly|tinyurl\.com|t\.co|goo\.gl|is\.gd|cutt\.ly|rebrand\.ly|shorturl\.at|s\.id|rb\.gy)\//i.test(raw)) return '短链';
  if (/\b(?:https?:\/\/)?(?:[a-z0-9-]+\.)+(?:com|net|org|io|xyz|top|vip|cc|me|info|site|online|club|shop|store|live|pro|app|link|click|icu|buzz|work|fun|one|today|world|life|space|website|tech|ai|gg|tv|pw|su|ru|cn|co|us|uk|de|fr|jp|kr|tw|hk|sg|my|id|vn|th|ph|in|br|mx|es|it|nl|pl|tr|ae|sa|eg|pk|bd|mm|kh|ua|bet|casino|poker|xxx|adult|sex|porn|cam|chat|group|social|dating|love|fans|money|finance|crypto|market|sale|win|game|games|play|cloud|dev)\b(?:\/\S*)?/i.test(raw)) return '链接';
  if (/\b[a-z0-9][a-z0-9-]*\.[a-z]{2,}\/\S+/i.test(raw)) return '链接'; // 带路径的域名不论后缀都算链接
  if (/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/.test(raw)) return '裸IP';
  if (/\bT[1-9A-HJ-NP-Za-km-z]{33}\b/.test(raw) || /\b0x[a-fA-F0-9]{40}\b/.test(raw) || /\bbc1[a-z0-9]{25,}\b/i.test(raw)) return '钱包地址';
  // 中文数字写的联系方式：一三八零零一三八零零零、扣扣一二三四五六
  const cn = raw.replace(/[一二三四五六七八九零〇幺两]/g,
    (c) => ({ 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9', 零: '0', 〇: '0', 幺: '1', 两: '2' })[c]);
  const digits = cn.replace(/[\s\-()._/]/g, '');
  if (/(?:\+?86)?1[3-9]\d{9}\b/.test(digits)) return '电话';
  if (/\+\d[\d\s\-().]{6,}\d/.test(raw)) return '电话'; // 外国号码联系卡（+国家码）
  if (/(微信|vx|v信|wx|wechat)\s*[:：]?\s*[a-zA-Z0-9][-_a-zA-Z0-9]{5,19}/i.test(cn)) return '微信号';
  if (/加\s*v\s*(?:[:：]\s*|\s+)[a-zA-Z0-9][-_a-zA-Z0-9]{5,19}/i.test(cn)) return '微信号';
  if (/(?:qq\s*(?:号|群)?|扣扣|企鹅号)\s*[:：]?\s*(?:\d[\s\-.]?){5,12}/i.test(cn)) return 'QQ号';
  return null;
}

// 广告检测：多族证据组合命中，避免误伤正常聊天。
// 强短语单独命中；其余需至少两族同时出现。
const AD_STRONG = ['色情','黄片','成人视频','成人直播','裸聊','约炮','嫖娼','卖淫','援交','一夜情','同城约','上门服务','特殊服务','嫩模','外围','包夜','出台','楼凤','莞式','桑拿','洗浴中心','赌博','赌球','赌马','百家乐','老虎机','轮盘','扑克王','德州扑克','棋牌','彩票','时时彩','六合彩','快三','北京赛车','幸运飞艇','毒品','冰毒','海洛因','大麻','摇头丸','K粉','麻古','罂粟','鸦片','可卡因','芬太尼','迷药','春药','壮阳药','伟哥','代收代付', '代付代收', '日量', '跑量', '刷单', '兼职日结', '日结兼职', '稳赚', '躺赚', '博彩', '赌场', '洗钱', '跑分', '四方支付', '支付通道','seqing','huangpian','luoliao','yuepao','baijiale','bingdu','hailuoyin','yaotouwan']; // dubo/dama 太短会误伤英文（DuBois/damage），混写形由混写正则抓
const AD_FAMILIES = [
  ['代收', '代付', '代充', '收付', '出款', '入款', '承兑'],
  ['客户的选择', '客户选择', '万客户', '客户', '选择我们', '行业标杆', '核心竞争力'],
  ['稳定运营', '不间断运营', '稳定服务', '24h在线', '24小时在线', '全年无休', '随时响应', '长期稳定', '专业服务', '服务为核心'],
  ['免费领取', '限时优惠', '返利', '返佣', '赚钱', '月入', '日入', '高薪', '兼职', '招代理', '代理加盟', '招商'],
  ['联系客服', '私聊我', '加我', '联系我', '咨询客服', '点击链接', '点击进入', '立即加入', '马上加入'],
  ['流水', '资金盘', '投资理财', '高收益', '保本', 'USDT', 'usdt', 'TRX', 'trx'],
];
export function matchAd(text) {
  const flat = squash(text);
  if (!flat) return null;
  const flatLeet = leetFold(flat);
  for (const w of AD_STRONG) {
    const sw = squash(w);
    if (flat.includes(sw) || flatLeet.includes(sw)) return w;
    // 中文强词夹字母/数字（色a情、赌1博）、混写拼音（色qing、赌bo、s3qing）也算；
    // 英文强词不夹字匹配，免得跨词误伤
    if (/[\u4e00-\u9fff]/.test(sw) && sw.length >= 2) {
      const re = mixedRegex(sw);
      if (re.test(flat) || re.test(flatLeet)) return w;
    }
  }
  let hits = 0;
  let first = null;
  for (const fam of AD_FAMILIES) {
    const hit = fam.find((w) => flat.includes(squash(w)));
    if (hit) { hits++; first = first || hit; }
  }
  // 代收代付被符号/拼音拆开（代 | shou dai | 付）也算一族
  if (/代.{0,10}付/.test(flat) || /shoudai|daifu/.test(flat)) { hits++; first = first || '代收代付'; }
  // 联系方式/链接算一族证据
  if (matchLinkContact(text) || /@(?:\s*[A-Za-z0-9_]){3,}/.test(String(text || ''))) hits++;
  return hits >= 2 ? first || '广告' : null;
}

// 返回命中的词，没命中返回 null。
// 规则：@用户名 / 群组链接直接封；整条纯字母；整条单个数字；
// 广告组合命中；屏蔽词子串命中（抗混淆后比对）。
export function matchBlocked(text, blockedKeywords, opts = {}) {
  const raw = normalizeText(String(text || '')).trim();
  if (!raw) return null;
  if (/@(?:[\s.\-]*[A-Za-z0-9_]){3,}/.test(raw)) return '@用户名'; // @ u s e r、@ab.cd 逐字/点分隔也算
  const compact = raw.replace(/[\[(\{<]\s*(?:\.|。|·|・|•|‧|։|۔|dot|点)\s*[\])\}>]/gi, '.')
    .replace(/([a-z0-9])\s*点\s*(?=[a-z]{2,})/gi, '$1.')
    .replace(/[。·・•‧։۔]/g, '.').replace(/\s*\.\s*/g, '.').replace(/\s*\/\s*/g, '/');
  if (/\b(?:t\.me|telegram\.me|telegram\.dog)(?![a-z0-9])/i.test(compact) || /(?:tg|telegram):\s*\/\//i.test(raw)) return '群组链接';
  const ad = matchAd(raw);
  if (ad) return ad;
  const flat = squash(raw);
  const flatLeet = leetFold(flat);
  for (const word of parseKeywords(blockedKeywords)) {
    const w = squash(word);
    if (!w) continue;
    if (flat.includes(w)) return word;
    const py = toPinyin(w);
    if (py && (flat.includes(py) || flatLeet.includes(py))) return word;
    // 夹字/混写识别：字间可夹最多 6 个字母/数字，每字可写汉字或拼音
    // （广x告、广gao、guang告、gu4nggao）；不夹汉字，免误伤正常句子
    if (w.length >= 2) {
      const re = mixedRegex(w);
      if (re.test(flat) || re.test(flatLeet)) return word;
    }
  }
  // 纯字母/单数字只判正文本身：审核文本含昵称时关掉，免得无正文消息被纯字母昵称误封
  if (opts.checkPure !== false && /^[A-Za-z]+$/.test(raw)) return raw;
  if (opts.checkPure !== false && /^[0-9]$/.test(raw)) return raw;
  return null;
}

// 审核文本：正文 + 说明 + 转发来源 + 引用文本 + 内联按钮文字/URL +
// 访客昵称 + 链接。转发/引用进来的内容同样过屏蔽池，命中直接拦截。
export function messageText(msg) {
  if (!msg) return '';
  const parts = [msg.text, msg.caption, msg.author_signature,
    msg.contact?.first_name, msg.contact?.last_name, msg.contact?.phone_number, msg.contact?.vcard,
    msg.venue?.title, msg.venue?.address, msg.poll?.question, msg.poll?.explanation,
    ...(msg.poll?.options || []).map((o) => o.text),
    msg.checklist?.title, ...(msg.checklist?.tasks || []).map((t) => t.text),
    msg.game?.title, msg.game?.description, msg.game?.text,
    msg.invoice?.title, msg.invoice?.description,
    msg.web_app_data?.data, msg.giveaway?.prize_description, msg.giveaway_winners?.prize_description,
    msg.gift?.text, msg.unique_gift?.name, msg.pinned_message?.text, msg.pinned_message?.caption,
    msg.external_reply?.chat?.title,
    msg.via_bot?.username ? `@${msg.via_bot.username}` : '', // 内联机器人发出的消息按 @用户名算
    msg.sender_chat?.username ? `@${msg.sender_chat.username}` : '',
    msg.document?.file_name, msg.video?.file_name, msg.audio?.file_name, msg.audio?.title, msg.audio?.performer,
    msg.sticker?.set_name, msg.sticker?.emoji, msg.animation?.file_name, msg.voice?.file_name];
  if (msg.from) parts.push(msg.from.first_name, msg.from.last_name, msg.from.username);
  const o = msg.forward_origin;
  if (o) {
    parts.push(o.chat?.title, o.chat?.username, o.sender_user?.first_name, o.sender_user?.username, o.sender_user_name);
  }
  if (msg.forward_from_chat) parts.push(msg.forward_from_chat.title, msg.forward_from_chat.username);
  if (msg.forward_from) parts.push(msg.forward_from.first_name, msg.forward_from.username);
  if (msg.forward_sender_name) parts.push(msg.forward_sender_name);
  // 不查引用文本：引用的是别人的话，访客引用管理员/机器人消息不该被封
  for (const e of [...(msg.entities || []), ...(msg.caption_entities || [])]) {
    if (e.url) parts.push(e.url);
    // text_mention 正文里没有 @，但点开就是对方主页，按 @用户名算
    if (e.user?.username) parts.push(`@${e.user.username}`);
    if (e.user?.first_name) parts.push(e.user.first_name);
  }
  const rows = msg.reply_markup?.inline_keyboard || [];
  for (const row of rows) for (const b of row || []) parts.push(b.text, b.url, b.web_app?.url, b.login_url?.url);
  const kbRows = msg.reply_markup?.keyboard || [];
  for (const row of kbRows) for (const b of row || []) parts.push(typeof b === 'string' ? b : b?.text);
  return parts.filter(Boolean).join(' ');
}

export function isForwarded(msg) {
  return !!(msg?.forward_origin || msg?.forward_from_chat || msg?.forward_from || msg?.forward_sender_name || msg?.forward_date);
}
