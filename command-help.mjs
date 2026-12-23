// Keep the two standalone QQ bridges' public command names and examples in sync.
const groups = [
  ['会话', [
    ['resume', '最近会话，按标题或工作区查找', 'resume search recent 接管 搜索 查找', [
      ['/resume', '按最近活动排序，每页 10 条'],
      ['/resume keyword', '筛选会话，纯数字加引号，例如 /resume "2026"'],
      ['/resume 2', '接管第 2 条，编号有效 30 分钟'],
      ['/resume next', '下一页'], ['/resume prev', '上一页'],
      ['/resume current', '查看当前接管目标']
    ]],
    ['exit', '退出接管，回到普通 QQ 会话', 'return back'],
    ['new', '开始新的 QQ 会话', 'reset clear 新建'],
    ['stop', '停止当前 QQ 请求，已交给桌面的任务可能继续', 'cancel 中止']
  ]],
  ['工作区', [
    ['workspace', '列出工作区，/workspace 2 查看会话', 'project 工作区', [
      ['/workspace', '列出工作区'], ['/workspace page 2', '查看第 2 页工作区'],
      ['/workspace 2', '列出第 2 个工作区的会话'], ['/threads 2', '查看该工作区第 2 页会话'],
      ['/switch 1', '接管第 1 条会话']
    ]],
    ['threads', '工作区的会话翻页，例如 /threads 2', 'workspace project 工作区'],
    ['sessions', '跨工作区列出会话，/sessions name 按工作区筛选', 'workspace workspaces project'],
    ['switch', '接管列表中的会话，例如 /switch 1', 'workspace sessions 切换', [
      ['/switch 1', '按 /sessions 或 /workspace 的编号接管，5 分钟内有效'],
      ['/switch main', '退出接管，等同 /exit']
    ]]
  ]],
  ['对话与附件', [
    ['sync','查看接管会话的最近对话和附件','history 同步'],
    ['md','把最近的完整回复作为 .md 文件发送','markdown 文档 导出 附件',[
      ['/md','导出最近完成的回复，也可引用新版机器人的回复或推送'],
      ['/md 2','导出倒数第二条已完成回复，范围为最近六轮']
    ]],
    ['media','查看附件，例如 /media 2','files 图片 视频 媒体', [
      ['/media 2','第 2 页附件'], ['/images','仅图片'], ['/videos','仅视频']
    ]],
    ['images','查看图片，例如 /images 2','media screenshots 截图'],
    ['videos','查看视频，例如 /videos 2','media mp4']
  ]],
  ['推送', [
    ['push', '查看推送状态，/help push 查看开关', 'notify notifications 自动推送 图片 视频', [
      ['/push status', '查看自动推送状态'], ['/push all', '查看开启范围'],
      ['/push all confirm', '开启所有工作区的新回复、图片和视频推送'],
      ['/push off', '关闭自动推送']
    ]]
  ]],
  ['机器人', [
    ['status', '查看连接和当前会话状态', 'bot-status 在线'],
    ['ping', '测试机器人连接', 'bot-ping 在线'],
    ['version', '查看版本', 'bot-version'],
    ['me', '查看自己的 QQ OpenID', 'bot-me 身份'],
    ['help', '查找指令，例如 /help resume 或 /help push', 'bot-help 帮助']
  ]]
];

export function commandHelp(raw = '', extras = []) {
  const normalize = s => s.normalize('NFKC').toLowerCase().trim().replace(/^\//, '');
  const query = normalize(raw);
  const sections = [...groups, ...extras];
  const rows = sections.flatMap(([, items]) => items);
  const exact = rows.find(([name]) => name === query);
  if (exact) {
    const [name, description,, examples] = exact;
    const children = rows.filter(([sub])=>sub.startsWith(name+' ')).map(([sub,note])=>['/'+sub,note]);
    return ['**/' + name + '** · ' + description,
      ...[...(examples || []),...children].map(([cmd, note]) => cmd + ' · ' + note)].join('\n');
  }
  const lines = [];
  for (const [heading, entries] of sections) {
    const selected = entries.filter(row => {
      const text = normalize(heading + ' ' + row.flat(2).join(' '));
      return query.split(/\s+/).every(word => text.includes(word));
    });
    if (!selected.length) continue;
    lines.push(['**' + heading + '**', ...selected.map(([name,desc]) => '/' + name + ' · ' + desc)].join('\n'));
  }
  if (!lines.length) return '没有匹配的指令。发送 /help 查看全部，或试试 /help resume。';
  return ['**QQ 指令** · /help keyword 查找用法', ...lines].join('\n\n');
}
