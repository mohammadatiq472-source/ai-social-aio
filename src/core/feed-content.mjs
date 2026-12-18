export const FEED_IMAGE_LIMIT = 9;

export function normalizeFeedBody(value) {
  if (value === undefined) return '';
  return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : value;
}

export function feedContentProblem(body, attachmentIds) {
  if (!Array.isArray(attachmentIds) || attachmentIds.length > FEED_IMAGE_LIMIT
      || attachmentIds.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    return `attachment_ids 必须是正整数数组，最多 ${FEED_IMAGE_LIMIT} 张图`;
  }
  if (typeof body !== 'string' || body.length > 4000 || (!body && !attachmentIds.length)) {
    return '请填写文字或添加图片，正文最多 4000 字';
  }
  return null;
}
