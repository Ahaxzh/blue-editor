// 默认欢迎文档内容

import { PROJECT_REPO_URL } from './projectShare';

export const WELCOME_MD = `# 欢迎使用 Blue Editor

极轻、极快、完全本地的**所见即所得**中文 Markdown 写作与发布台。

> [!TIP]
> 直接在任意空行输入 \`/\` 唤出斜杠块菜单；按 \`Ctrl+K\` 打开万能命令面板；选中一段文字即可一键生成「金句卡片」。

## 为什么你会离不开它

- **真·所见即所得内核**：大文档毫秒级打开，打字跟手零卡顿
- **专业多格式剪贴板**：代码块一键复制纯代码，选区复制绝不乱套反引号
- **一稿多发直出**：公众号 / 知乎 / 掘金一键复制、小红书金句卡片、免依赖直出 Word 与无页眉页脚 PDF
- **中文隐形管家**：\`Ctrl+Shift+T\` 一键修正中英文空格与标点，且原生支持 \`Ctrl+Z\` 撤回

## 今日写作清单（点击方框勾选）

- [ ] 试试在下方空行敲 \`/\` 唤出斜杠块菜单
- [ ] 按 \`Ctrl+K\` 打开万能命令面板一键切皮肤
- [x] 安装包瘦身至几 MB，启动眨眼秒开

## 代码块体验（右上角一键纯代码复制）

\`\`\`typescript
const greet = (name: string) => \`Hello, \${name}!\`;
console.log(greet('Blue Editor'));
\`\`\`

## 所见即所得表格（点击表格任意单元格浮出操作条）

| 能力 | 老版本 (Electron + Vditor) | 新架构 |
| --- | --- | --- |
| 安装包体积 | 111 MB | ~3 MB |
| 大文档打开 | ~5000 ms | 几十毫秒 |
| 中文排版撤销 | 需菜单还原 | 原生 Ctrl+Z |

## 数学公式（点击公式原地编辑）

质能方程：$E = mc^2$

$$
\\int_{-\\infty}^{+\\infty} e^{-x^2} dx = \\sqrt{\\pi}
$$

---

> 如果觉得 Blue Editor 顺手，欢迎到 [GitHub](${PROJECT_REPO_URL}) 点个 Star，或推荐给同样常用 Markdown 的朋友和同事。
`;

