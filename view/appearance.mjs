const fonts = ['', 'Microsoft YaHei UI', 'DengXian', 'SimHei', 'SimSun', 'KaiTi'];
const color = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;

export function sanitizeAppearance(value = {}) {
  if (!value || typeof value !== 'object') value = {};
  const family = typeof value.fontFamily === 'string' ? value.fontFamily.trim().slice(0, 100) : '';
  return {
    fontFamily: /[\x00-\x1f\x7f]/.test(family) ? '' : family,
    bold: value.bold === true,
    fontSize: Number.isFinite(value.fontSize) ? Math.max(10, Math.min(24, value.fontSize)) : 14,
    letterSpacing: Number.isFinite(value.letterSpacing) ? Math.max(-1, Math.min(4, value.letterSpacing)) : 0,
    verticalOffset: Number.isFinite(value.verticalOffset) ? Math.max(-12, Math.min(12, value.verticalOffset)) : 0,
    color: color(value.color),
    highlightColor: color(value.highlightColor),
    showTitle: value.showTitle !== false,
    showArtist: value.showArtist !== false,
    maxPluginWidth: Number.isFinite(value.maxPluginWidth) ? Math.max(220, Math.min(1600, Math.round(value.maxPluginWidth))) : 600,
    infoWidth: Number.isFinite(value.infoWidth) ? Math.max(60, Math.min(220, value.infoWidth)) : 120,
    titleFontSize: Number.isFinite(value.titleFontSize) ? Math.max(8, Math.min(16, value.titleFontSize)) : 12,
    titleVerticalOffset: Number.isFinite(value.titleVerticalOffset) ? Math.max(-8, Math.min(8, value.titleVerticalOffset)) : 0,
    controlsVerticalOffset: Number.isFinite(value.controlsVerticalOffset) ? Math.max(-8, Math.min(8, value.controlsVerticalOffset)) : 0,
    titleColor: color(value.titleColor),
  };
}

export function appearanceFromSettings(values = {}) {
  if (!values || typeof values !== 'object') values = {};
  return sanitizeAppearance({
    fontFamily: values.fontPreset === 'custom' ? values.customFont : (fonts.includes(values.fontPreset) ? values.fontPreset : ''),
    bold: values.lyricBold,
    fontSize: values.lyricFontSize,
    letterSpacing: values.lyricLetterSpacing,
    verticalOffset: values.lyricVerticalOffset,
    color: values.customColors === true ? values.lyricColor : null,
    highlightColor: values.customColors === true ? values.lyricHighlightColor : null,
    showTitle: values.showTitle,
    showArtist: values.showArtist,
    maxPluginWidth: values.maxPluginWidth,
    infoWidth: values.infoWidth,
    titleFontSize: values.titleFontSize,
    titleVerticalOffset: values.titleVerticalOffset,
    controlsVerticalOffset: values.controlsVerticalOffset,
    titleColor: values.customTitleColor === true ? values.titleColor : null,
  });
}

export function lyricFontStack(family) {
  return family ? `"${family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}", "Segoe UI", "Microsoft YaHei UI", sans-serif` : '';
}

export const lyricSettings = [
  { key: 'maxPluginWidth', type: 'number', label: '插件最大宽度（px）', defaultValue: 600, min: 220, max: 1600, step: 1,
    description: '整个任务栏播放器的宽度上限（逻辑像素），包括封面、曲名、控制按钮、歌词及时间。空间不足时自动缩短，空间恢复时最多恢复到此宽度；立即生效。' },
  { key: 'fontPreset', type: 'select', label: '歌词字体', defaultValue: '', options: [
    { value: '', label: '默认字体' }, { value: 'Microsoft YaHei UI', label: '微软雅黑' },
    { value: 'DengXian', label: '等线' }, { value: 'SimHei', label: '黑体' },
    { value: 'SimSun', label: '宋体' }, { value: 'KaiTi', label: '楷体' }, { value: 'custom', label: '自定义字体' },
  ] },
  { key: 'customFont', type: 'text', label: '自定义字体名称', defaultValue: '', placeholder: '例如：霞鹜文楷',
    description: '上方选择“自定义字体”后，填写电脑上已安装的字体名称。不存在的字体会使用默认字体。' },
  { key: 'lyricFontSize', type: 'number', label: '歌词字号', defaultValue: 14, min: 10, max: 24, step: 1 },
  { key: 'lyricBold', type: 'boolean', label: '歌词字体加粗', defaultValue: false,
    description: '开启后歌词及等待文案使用粗体，关闭后恢复常规字重。立即生效，不影响曲名、歌手和时间。' },
  { key: 'lyricLetterSpacing', type: 'number', label: '歌词字距（px）', defaultValue: 0, min: -1, max: 4, step: 0.1,
    description: '正数拉开字距，负数收紧字距。只影响歌词，调整后立即生效。' },
  { key: 'lyricVerticalOffset', type: 'number', label: '歌词上下偏移（px）', defaultValue: 0, min: -12, max: 12, step: 0.1,
    description: '负数向上，正数向下，0 为原始位置。只移动歌词，立即生效；偏移过大可能裁切歌词或与进度条重叠。' },
  { key: 'customColors', type: 'boolean', label: '自定义歌词颜色', defaultValue: false,
    description: '开启后使用下面两种颜色；关闭时跟随任务栏深浅主题。进度条跟随已唱部分高亮色，时间和按钮保持原样。' },
  { key: 'lyricColor', type: 'color', label: '普通歌词颜色', defaultValue: '#f4f5f7' },
  { key: 'lyricHighlightColor', type: 'color', label: '已唱部分高亮色', defaultValue: '#8bd7ff' },
  { key: 'showTitle', type: 'boolean', label: '显示曲名', defaultValue: true,
    description: '独立显示曲名，长曲名自动往返滚动。空间过小时自动隐藏。' },
  { key: 'showArtist', type: 'boolean', label: '显示歌手', defaultValue: true, description: '曲名下方显示歌手，关闭时仅显示曲名。' },
  { key: 'infoWidth', type: 'number', label: '歌曲信息最大宽度（px）', defaultValue: 120, min: 60, max: 220, step: 1, description: '短曲名按实际文字宽度紧凑显示，长曲名到达上限后往返滚动；空间不足时进一步缩小。' },
  { key: 'titleFontSize', type: 'number', label: '曲名字号', defaultValue: 12, min: 8, max: 16, step: 1 },
  { key: 'titleVerticalOffset', type: 'number', label: '曲名上下偏移（px）', defaultValue: 0, min: -8, max: 8, step: 0.1,
    description: '负数向上，正数向下。实际移动限制在任务栏内，曲名和歌手一起移动。' },
  { key: 'controlsVerticalOffset', type: 'number', label: '控制按钮上下偏移（px）', defaultValue: 0, min: -8, max: 8, step: 0.1,
    description: '负数向上，正数向下。按钮不会移出任务栏，点击区域跟随移动。' },
  { key: 'customTitleColor', type: 'boolean', label: '自定义曲名颜色', defaultValue: false },
  { key: 'titleColor', type: 'color', label: '曲名颜色', defaultValue: '#f4f5f7' },
].map(field => ({ ...field, label: { 'zh-CN': field.label },
  ...(field.description ? { description: { 'zh-CN': field.description } } : {}),
  ...(field.options ? { options: field.options.map(option => ({ ...option, label: { 'zh-CN': option.label } })) } : {}),
}));
