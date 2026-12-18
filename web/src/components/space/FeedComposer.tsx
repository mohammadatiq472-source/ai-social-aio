import { useRef } from 'react'
import type { FeedImageDraft } from '../../hooks/useFeedImages'
import type { FeedVisibility } from '../../types'
import { feedPhotoGrid, measureFeedPhoto } from './FeedImages'
import { FEED_IMAGE_MAX, FEED_IMAGE_MIMES, FEED_MAX } from './limits'

interface FeedComposerProps {
  body: string
  visibility: FeedVisibility
  posting: boolean
  images: FeedImageDraft[]
  imageError: string
  onAddImages: (files: File[]) => void
  onRemoveImage: (preview: string) => void
  onRetryImage: (image: FeedImageDraft) => void
  onBodyChange: (value: string) => void
  onVisibilityChange: (value: FeedVisibility) => void
  onPublish: () => void
}

const VISIBILITY_OPTIONS: Array<{ value: FeedVisibility; label: string }> = [
  { value: 'friends', label: '好友可见' },
  { value: 'private', label: '仅自己' },
]

/**
 * 发布说说输入区（文案 / 可见范围 / 字数 / 发布按钮）。
 *
 * 为什么拆：这块只关心「受控输入 + 提交意图」，跟列表分页、乐观更新无关；
 * 空文案/超长等校验和 publish() 请求仍留在 SpaceView，这里只把动作回抛。
 * 注意 Ctrl/⌘+Enter 走 onPublish，普通 Enter 保留换行（原行为）。
 */
export function FeedComposer({
  body,
  visibility,
  posting,
  images,
  imageError,
  onAddImages,
  onRemoveImage,
  onRetryImage,
  onBodyChange,
  onVisibilityChange,
  onPublish,
}: FeedComposerProps) {
  const picker = useRef<HTMLInputElement>(null)
  const canPublish = !posting && (body.trim().length > 0 || images.length > 0)
    && images.every((image) => image.status === 'uploaded')
  return (
    <section className="feed-composer" aria-label="发布说说">
      <textarea
        className="feed-composer__input"
        value={body}
        rows={3}
        maxLength={FEED_MAX}
        placeholder="此刻在想什么…"
        aria-label="说说正文"
        onChange={(event) => onBodyChange(event.target.value)}
        onKeyDown={(event) => {
          // Ctrl / ⌘ + Enter 快捷发布；普通 Enter 保留换行
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            if (canPublish) onPublish()
          }
        }}
      />
      {images.length > 0 && (
        <ul className={`feed-image-drafts ${feedPhotoGrid(images.length)}`} aria-label="待发布图片">
          {images.map((image, index) => (
            <li className={`feed-image-draft feed-image-draft--${image.status}`} key={image.preview}>
              <img src={image.preview} alt={`图片 ${index + 1} 预览`}
                onLoad={measureFeedPhoto} />
              <div className="feed-image-draft__actions">
                {image.status === 'uploading' && <span role="status">上传中…</span>}
                {image.status === 'failed' && (
                  <button type="button" className="btn" aria-label={`重试上传图片 ${index + 1}`}
                    onClick={() => onRetryImage(image)} title={image.error}>重试</button>
                )}
                <button type="button" className="btn"
                  aria-label={image.status === 'uploading' ? `取消上传图片 ${index + 1}` : `删除图片 ${index + 1}`}
                  disabled={posting} onClick={() => onRemoveImage(image.preview)}>
                  {image.status === 'uploading' ? '取消' : '×'}
                </button>
              </div>
              {image.error && <span className="feed-image-draft__error" role="status">{image.error}</span>}
            </li>
          ))}
        </ul>
      )}
      {imageError && <p className="feed-image-draft__error" role="status">{imageError}</p>}
      <div className="feed-image-picker">
        <input ref={picker} type="file" multiple accept={FEED_IMAGE_MIMES.join(',')} hidden
          aria-label="选择说说图片" onChange={(event) => {
            onAddImages(Array.from(event.target.files || []))
            event.target.value = ''
          }} />
        <button type="button" className="btn" disabled={posting || images.length === FEED_IMAGE_MAX}
          onClick={() => picker.current?.click()}>添加图片</button>
        {images.length > 0 && <span>{images.length} / {FEED_IMAGE_MAX}</span>}
      </div>
      <div className="feed-composer__foot">
        <select
          className="feed-composer__vis"
          value={visibility}
          aria-label="可见范围"
          onChange={(event) => onVisibilityChange(event.target.value === 'private' ? 'private' : 'friends')}
        >
          {VISIBILITY_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <span className="feed-composer__counter">
          {body.length} / {FEED_MAX}
        </span>
        <button
          type="button"
          className="btn btn--primary feed-composer__submit"
          disabled={!canPublish}
          onClick={onPublish}
        >
          {posting ? '发布中…' : '发布'}
        </button>
      </div>
    </section>
  )
}
