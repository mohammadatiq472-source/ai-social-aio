import { useEffect, useRef, useState } from 'react'
import type { SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { useFocusTrap } from '../../hooks/useFocusTrap'
import type { FeedImage } from '../../types'

export function feedPhotoGrid(count: number) {
  return `feed-photo-grid feed-photo-grid--${count === 1 ? 1 : count <= 4 ? 2 : 3}`
}

export function measureFeedPhoto(event: SyntheticEvent<HTMLImageElement>) {
  const photo = event.currentTarget
  if (photo.naturalHeight > 0) {
    photo.parentElement?.style.setProperty('--feed-photo-aspect', String(photo.naturalWidth / photo.naturalHeight))
  }
}

function FeedLightbox({ photos, active, onChange, onClose }: {
  photos: { url: string; index: number }[]
  active: number
  onChange: (index: number) => void
  onClose: () => void
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  useFocusTrap(boxRef)
  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previous }
  }, [])

  const photo = photos[active]
  const multiple = photos.length > 1
  const turn = (direction: number) => onChange((active + direction + photos.length) % photos.length)

  return (
    <div
      ref={boxRef}
      className="lightbox feed-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="查看大图"
      tabIndex={-1}
      onClick={(event) => { if (event.target === event.currentTarget) onClose() }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose()
        if (multiple && event.key === 'ArrowLeft') turn(-1)
        if (multiple && event.key === 'ArrowRight') turn(1)
      }}
    >
      <button type="button" className="lightbox__close feed-lightbox__control" onClick={onClose} aria-label="关闭">✕</button>
      <img className="lightbox__img" src={photo.url} alt={`说说图片 ${photo.index + 1}`} />
      {multiple && (
        <div className="feed-lightbox__nav">
          <button type="button" className="feed-lightbox__control" onClick={() => turn(-1)} aria-label="上一张">‹</button>
          <span className="feed-lightbox__position" role="status">{active + 1} / {photos.length}</span>
          <button type="button" className="feed-lightbox__control" onClick={() => turn(1)} aria-label="下一张">›</button>
        </div>
      )}
    </div>
  )
}

export function FeedImages({ images }: { images: FeedImage[] }) {
  const [active, setActive] = useState<number | null>(null)
  const viewable = images.flatMap((image, index) => image.url ? [{ url: image.url, index }] : [])
  const current = viewable.findIndex((image) => image.index === active)
  return (
    <>
      <div className={`feed-images ${feedPhotoGrid(images.length)}`} aria-label="说说图片">
        {images.map((image, index) => {
          const label = `图片 ${index + 1}`
          const key = `${index}-${image.attachment_id}`
          if (!image.url) {
            return <span key={key} className="feed-image">{image.pending ? '图片审核中' : '图片不可用'}</span>
          }
          return (
            <button type="button" className="feed-image" key={key} aria-label={`查看${label}`}
              onClick={() => setActive(index)}>
              {image.thumbUrl ? (
                <img src={image.thumbUrl} alt="" loading="lazy" decoding="async"
                  onLoad={images.length === 1 ? measureFeedPhoto : undefined} />
              ) : '查看原图'}
            </button>
          )
        })}
      </div>
      {current >= 0 && createPortal(
        <FeedLightbox photos={viewable} active={current}
          onChange={(index) => setActive(viewable[index].index)} onClose={() => setActive(null)} />,
        document.body,
      )}
    </>
  )
}
