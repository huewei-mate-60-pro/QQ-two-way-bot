import assert from 'node:assert';
import { matchBlocked } from '../src/filter.js';
import { parseKeywords, normalize } from '../src/config.js';

// 屏蔽词：、分隔，子串命中
assert.equal(matchBlocked('原推广团队', '广告、推广、引流'), '推广');
assert.equal(matchBlocked('你好，在吗', '广告、推广'), null);
// 纯字母 / 单数字
assert.equal(matchBlocked('hello', ''), 'hello');
assert.equal(matchBlocked('7', ''), '7');
assert.equal(matchBlocked('7号', ''), null);
assert.equal(matchBlocked('hi 你好', ''), null);
// 解析
assert.deepEqual(parseKeywords('a、b，c;d\ne'), ['a', 'b', 'c', 'd', 'e']);
// 默认配置
const pm = normalize(null);
assert.equal(pm.verificationMode, 'quiz');
assert.equal(Math.round(pm.verifiedDays * 1440), 3);
assert.equal(pm.autoReplyEnabled, true);
assert.equal(pm.verifyPassedDeleteSec, 60);
assert.equal(pm.banNoticeText, '🚫 你已触发违禁词遭到封禁');
assert.equal(normalize({ pmBot: { banNoticeText: '自定义' } }).banNoticeText, '自定义');
assert.equal(normalize({ pmBot: { banNoticeText: '  ' } }).banNoticeText, '🚫 你已触发违禁词遭到封禁');
assert.equal(normalize({ pmBot: { verifyPassedDeleteSec: 30 } }).verifyPassedDeleteSec, 30);
assert.equal(normalize({ pmBot: { verifyPassedDeleteSec: 0 } }).verifyPassedDeleteSec, 0);
assert.equal(normalize({ pmBot: { verifyPassedDeleteSec: 'x' } }).verifyPassedDeleteSec, 60);
// 旧配置兼容
const pm2 = normalize({ pmBot: { blockedKeywords: 'x、y', verifiedDays: 3 / 1440, verificationMode: 'quiz' } });
assert.equal(pm2.blockedKeywords, 'x、y');
console.log('all sanity tests passed');
