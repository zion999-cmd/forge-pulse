import { useEffect, useState } from 'react'

/** 统一的时间驱动：让“当前动作持续时间”等实时数值平滑跳动 */
export function useNow(intervalMs = 250): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}
