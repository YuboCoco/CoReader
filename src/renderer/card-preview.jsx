import React from 'react';
import albumPreview from '../../assets/coreader-card-preview-album.jpg';

function PreviewLines({ widths }) {
  return <span className="elr-preview-lines">
    {widths.map((width) => <span key={width} style={{ width: width + '%' }} />)}
  </span>;
}

const waveform = [22, 36, 60, 39, 76, 55, 96, 66, 43, 72, 49, 32, 54, 28, 18];

const samples = {
  selection: <>
    <span className="elr-preview-source"><mark>Attention</mark> links tokens</span>
    <span className="elr-preview-translation">注意力连接各个词元</span>
  </>,
  recent: <>
    <span className="elr-preview-read-row">
      <span className="elr-preview-paper"><PreviewLines widths={[100, 88, 62]} /></span>
      <span className="elr-preview-document">Attention <span className="elr-preview-track"><span style={{ width: '66%' }} /></span></span>
    </span>
    <span className="elr-preview-read-row">
      <span className="elr-preview-paper"><PreviewLines widths={[80, 100, 66]} /></span>
      <span className="elr-preview-document">TimesNet <span className="elr-preview-track"><span style={{ width: '34%' }} /></span></span>
    </span>
  </>,
  terms: <>
    <strong className="elr-preview-term">Self-attention</strong>
    <span className="elr-preview-definition">衡量序列各位置<br />之间的关联。</span>
  </>,
  marks: <>
    <span className="elr-preview-marked">
      <PreviewLines widths={[100]} /><mark>关键结果</mark><PreviewLines widths={[83]} />
    </span>
    <span className="elr-preview-annotation"><span>对照实验</span><PreviewLines widths={[100, 63]} /></span>
  </>,
  notes: <>
    <span className="elr-preview-tabs"><span>本文</span><span>全局</span></span>
    <strong>实验记录</strong>
    <PreviewLines widths={[93, 71]} />
  </>,
  summary: <>
    <span className="elr-preview-section"><strong>方法</strong><PreviewLines widths={[100, 75]} /></span>
    <span className="elr-preview-section"><strong>结论</strong><PreviewLines widths={[100, 80, 61]} /></span>
  </>,
  references: <>
    <span className="elr-preview-reference"><strong>[1]</strong><span>Vaswani et al.</span><span>↗</span></span>
    <span className="elr-preview-reference"><strong>[2]</strong><span>Wu et al.</span><span>↗</span></span>
  </>,
  figure: <>
    <span className="elr-preview-chart">
      <span style={{ height: '33%' }} /><span style={{ height: '70%' }} />
      <span style={{ height: '51%' }} /><span style={{ height: '92%' }} />
    </span>
    <span className="elr-preview-equation"><em>y = Wx</em><PreviewLines widths={[100, 73]} /></span>
  </>,
  agent: <>
    <span className="elr-preview-question">主要结论是什么？</span>
    <span className="elr-preview-answer">捕捉长期依赖 <span>第 3 页</span></span>
  </>,
  album: <>
    <img src={albumPreview} width="384" height="204" alt="" draggable={false} />
    <span className="elr-preview-pagination"><span /><span /><span /></span>
  </>,
  ambient: <>
    <span className="elr-preview-wave">{waveform.map((height, index) => <span key={index} style={{ height: height + '%' }} />)}</span>
    <span className="elr-preview-player">
      <span className="elr-preview-play" />
      <span className="elr-preview-track"><span style={{ width: '70%' }} /></span>
    </span>
  </>,
  clock: <>
    <strong className="elr-preview-time">09:41</strong>
    <span className="elr-preview-date">12月2日 周三</span>
  </>,
};

export function CardPreview({ card }) {
  return <span className="elr-card-sample" data-sample={card} aria-hidden="true">{samples[card]}</span>;
}
