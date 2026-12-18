import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from '../api'
import { MAX_IMAGE_BYTES } from '../parts'
import type { Attachment } from '../types'
import { FEED_IMAGE_MAX, FEED_IMAGE_MIMES } from '../components/space/limits'

export interface FeedImageDraft {
  file: File
  preview: string
  status: 'uploading' | 'uploaded' | 'failed'
  attachment?: Attachment
  error?: string
}

export function useFeedImages() {
  const [images, setImages] = useState<FeedImageDraft[]>([])
  const [error, setError] = useState('')
  const previews = useRef(new Set<string>())
  const uploads = useRef(new Map<string, AbortController>())

  useEffect(() => {
    const active = uploads.current
    const urls = previews.current
    return () => {
      active.forEach((controller) => controller.abort())
      active.clear()
      urls.forEach((url) => URL.revokeObjectURL(url))
      urls.clear()
    }
  }, [])

  async function upload(image: FeedImageDraft) {
    if (uploads.current.has(image.preview)) return
    const controller = new AbortController()
    uploads.current.set(image.preview, controller)
    const update = (fields: Partial<FeedImageDraft>) => {
      if (controller.signal.aborted) return
      setImages((items) => items.map((item) => item.preview === image.preview ? { ...item, ...fields } : item))
    }
    update({ status: 'uploading', error: undefined })
    try {
      const { attachment } = await api.uploadAttachment(image.file, image.file.type, { signal: controller.signal })
      if (attachment.kind !== 'image' || !FEED_IMAGE_MIMES.includes(attachment.mime)) {
        update({ status: 'failed', error: '仅支持 JPG、PNG 或 WebP' })
        return
      }
      update({ status: 'uploaded', attachment })
    } catch (cause) {
      update({ status: 'failed', error: cause instanceof ApiError ? cause.message : '上传失败' })
    } finally {
      uploads.current.delete(image.preview)
    }
  }

  function add(files: File[]) {
    const next: FeedImageDraft[] = []
    let message = ''
    for (const file of files) {
      if (previews.current.size >= FEED_IMAGE_MAX) {
        message = `每条说说最多 ${FEED_IMAGE_MAX} 张图片`
        break
      }
      if (!FEED_IMAGE_MIMES.includes(file.type) || file.size > MAX_IMAGE_BYTES || !file.size) {
        message = `请选择 ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB 以内的 JPG、PNG 或 WebP 图片`
        continue
      }
      const preview = URL.createObjectURL(file)
      previews.current.add(preview)
      next.push({ file, preview, status: 'uploading' })
    }
    setError(message)
    setImages((items) => [...items, ...next])
    next.forEach((image) => void upload(image))
  }

  function remove(preview: string) {
    uploads.current.get(preview)?.abort()
    previews.current.delete(preview)
    URL.revokeObjectURL(preview)
    setImages((items) => items.filter((image) => image.preview !== preview))
    setError('')
  }

  function clear() {
    previews.current.forEach((preview) => {
      uploads.current.get(preview)?.abort()
      URL.revokeObjectURL(preview)
    })
    previews.current.clear()
    setImages([])
    setError('')
  }

  return { images, error, add, remove, clear, retry: upload }
}
