import { isMermaidLanguage } from './mermaid';

export function findMermaidBlocks(root: ParentNode) {
  const blocks: Array<{ pre: HTMLPreElement; code: HTMLElement; source: string }> = [];
  for (const code of root.querySelectorAll<HTMLElement>('pre > code:only-child')) {
    if ([...code.classList].some(name => name.startsWith('language-') && isMermaidLanguage(name.slice(9)))) {
      blocks.push({ pre: code.parentElement as HTMLPreElement, code, source: code.textContent ?? '' });
    }
  }
  return blocks;
}
