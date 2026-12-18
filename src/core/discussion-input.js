// Only interpret a direct request at the start of user input, before skill expansion.
// The subject is data. Never interpret switches embedded in it as meeting options.
const polite = /^(?:请你|请|麻烦你|麻烦|帮我)\s*(?:帮我)?\s*/;
const convene = /^(?:组织|召集|发起|启动|安排|召开|开|让|邀请|使用|用)(?:一场|一次|一个|个)?\s*/;
const group = /^(多(?:个|位|名)?|几[个位名]|[二两三四234][个位名]?)\s*(不同的?\s*)?(?:agents?|智能体|模型|子代理)\s*/i;
const counts = { 二:2, 两:2, 三:3, 四:4 };
const action = /^(?:来|一起|分别|独立|进行|展开|开展|参与)?\s*(?:交叉评审|交叉讨论|讨论|开会|会议)(?:一下)?\s*/;
const skill = /^(?:(?:使用|调用|用|通过|启用)\s*`?multi-agent-deliberation`?|\/skill:multi-agent-deliberation)(?=\s|[：:，,对来讨评]|$)\s*/i;
const about = /^对(.+?)(?:展开|进行|开展)(?:多\s*Agent\s*)?(?:讨论|交叉评审)[。！!]?$/i;
const optOut = /(?:不要|不用|禁止|(?<![特分区])别|先不|暂不|无需|不允许|取消)\s*(?:真的?|实际|自动|直接|再|立即|马上)?\s*(?:启动|发起|组织|开|委派|调用|派发|讨论|使用|多|agent)/i;
const meta = /[吗呢][?？。!！]?$|这句话|这条命令|这个命令|是什么意思|怎么用|如何使用|是否会触发|能否触发|只是示例|仅作示例/;
// A conjunction or possessive directly after the verb usually means the
// meeting itself is being discussed. An explicit topic separator disambiguates.
const incomplete = /^(?:的|和|与|跟|vs\b(?!\s+code\b)|并发表|并(?!发|行)|然后|再|接着|之后|之前|的话|[会组][。！!？?]?$)/i;
const sequence = /^(?:后(?!端|台|续|备|果|期|缀)|时(?:[，,]|会|有|能|要|如何|怎么|是否|为什么))/;
const aboutMeeting = /^(?:大概|通常|一般|预计)?(?:会不会|会有|会用|会选|有什么|能不能|需要|要多久|要多少|在哪里|怎么|如何(?:开始|启动|发起|调用|配置|登记)|失败了|没有响应|没反应)/;

export function meetingInput(event) {
  if (!['interactive','rpc'].includes(event.source) || event.streamingBehavior || event.images?.length ||
      typeof event.text !== 'string') return;
  const line = event.text.trim();
  if (/[\r\n\u2028\u2029]/.test(line) || optOut.test(line) || meta.test(line)) return;
  const request = line.replace(polite, '');
  let topic;
  let flags = '';
  if (skill.test(request)) {
    topic = request.replace(skill, '').replace(/^(?:来|进行)?\s*(?:讨论|评审)(?:一下)?\s*/, '');
  } else {
    const rest = request.replace(convene, '');
    const match = group.exec(rest);
    if (!match) return;
    const tail = rest.slice(match[0].length);
    // Bare descriptions such as “多 Agent 讨论失败了” are ordinary conversation.
    if (rest === line && !/^(?:会议|讨论)[：:]/.test(tail)) return;
    if (about.test(tail)) topic = tail;
    else if (action.test(tail)) topic = tail.replace(action, '').replace(/^[，,：:]?\s*(?:来|一起)?讨论(?:一下)?\s*/, '');
    else return;
    const n = counts[match[1][0]] ?? Number(match[1][0]);
    if (n) flags += ` --members ${n}`;
    if (match[2]) flags += ' --distinct';
  }
  if (incomplete.test(topic) || sequence.test(topic) || aboutMeeting.test(topic)) return;
  topic = topic.replace(/^[，,：:]\s*/, '').replace(about, '$1').trim();
  if (!topic || /^[。！!？?]+$/.test(topic) || topic.startsWith('--')) throw Error('请提供明确议题，例如 /discuss start 评审升级方案');
  return `start${flags} ${topic}`;
}
