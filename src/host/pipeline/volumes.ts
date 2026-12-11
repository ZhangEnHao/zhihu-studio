/**
 * 自动分卷：单本书条目太多时按主题顺序切卷（对应 zhihuhelp 的「自动分卷」）。
 * 单卷时产物直接落在书籍根目录，多卷时每卷一个 `第N卷/` 子目录，阅读与分享都更省事。
 */
import type { ItemRecord } from '../../shared/contracts.js';
import type { TopicDraft } from '../book/classify.js';

export interface VolumePlan {
  index: number;
  count: number;
  topics: TopicDraft[];
  items: ItemRecord[];
  /** 相对书籍根目录的子目录名（单卷为空串）。 */
  dirName: string;
}

export function planVolumes(
  topics: TopicDraft[],
  itemsById: Map<string, ItemRecord>,
  limit: number,
): VolumePlan[] {
  const total = topics.reduce((sum, topic) => sum + topic.items.length, 0);
  if (!limit || limit <= 0 || total <= limit || topics.length === 0) {
    return [
      {
        index: 1,
        count: 1,
        topics,
        items: collect(topics, itemsById),
        dirName: '',
      },
    ];
  }

  const volumeTopics: TopicDraft[][] = [];
  let current: TopicDraft[] = [];
  let currentCount = 0;
  let splitIndex = 0;

  const flush = (): void => {
    if (current.length) volumeTopics.push(current);
    current = [];
    currentCount = 0;
  };

  for (const topic of topics) {
    if (topic.items.length > limit) {
      // 单个主题就超限：拆成「主题（续N）」
      flush();
      let chunk = 0;
      for (let offset = 0; offset < topic.items.length; offset += limit) {
        chunk += 1;
        splitIndex += 1;
        const slice = topic.items.slice(offset, offset + limit);
        volumeTopics.push([
          {
            name: chunk === 1 ? topic.name : `${topic.name}（续${chunk}）`,
            dir: `${topic.dir}-${String(splitIndex).padStart(2, '0')}`,
            items: slice,
            kind: topic.kind,
          },
        ]);
      }
      continue;
    }
    if (currentCount + topic.items.length > limit) flush();
    current.push(topic);
    currentCount += topic.items.length;
  }
  flush();

  const count = volumeTopics.length;
  return volumeTopics.map((volumeTopicList, index) => ({
    index: index + 1,
    count,
    topics: renumber(volumeTopicList),
    items: collect(volumeTopicList, itemsById),
    dirName: `第${index + 1}卷`,
  }));
}

function renumber(topics: TopicDraft[]): TopicDraft[] {
  return topics.map((topic, index) => {
    const bare = topic.dir.includes('_') ? topic.dir.split('_').slice(1).join('_') : topic.dir;
    return { ...topic, dir: `${String(index + 1).padStart(2, '0')}_${bare}` };
  });
}

function collect(topics: TopicDraft[], itemsById: Map<string, ItemRecord>): ItemRecord[] {
  const out: ItemRecord[] = [];
  const seen = new Set<string>();
  for (const topic of topics) {
    for (const id of topic.items) {
      if (seen.has(id)) continue;
      seen.add(id);
      const item = itemsById.get(id);
      if (item) out.push(item);
    }
  }
  return out;
}
