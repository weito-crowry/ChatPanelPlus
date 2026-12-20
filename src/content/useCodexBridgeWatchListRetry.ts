import { useEffect, useRef, useState } from 'react';
import type { WatchListRequestCoordinator } from './codexbridge-watch-list-coordinator.ts';
import { scheduleWatchListRetry, watchListRetryRemainingSeconds, type WatchListRetrySnapshot } from './codexbridge-watch-list-retry.ts';

export function useCodexBridgeWatchListRetry(snapshot: WatchListRetrySnapshot, coordinator: WatchListRequestCoordinator,
  routeId: string | null, routeGeneration: number, onRetry: () => void, scheduleRetry = true): number | null {
  const [now, setNow] = useState(Date.now);
  const retryCallback = useRef(onRetry);
  retryCallback.current = onRetry;

  useEffect(() => {
    if (!scheduleRetry || snapshot.status !== 'waiting_retry' || snapshot.nextRetryAt === null || snapshot.routeId === null
      || snapshot.routeId !== routeId || snapshot.routeGeneration !== routeGeneration) return;
    const { nextRetryAt } = snapshot;
    const requestRouteId = snapshot.routeId;
    const requestRouteGeneration = snapshot.routeGeneration;
    return scheduleWatchListRetry(nextRetryAt, Date.now, {
      setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimeout: (handle) => window.clearTimeout(handle as number),
    }, () => coordinator.isRouteCurrent(requestRouteId, requestRouteGeneration)
      && coordinator.getRetrySnapshot().status === 'waiting_retry' && coordinator.isRetryDue(),
    () => retryCallback.current());
  }, [coordinator, snapshot.status, snapshot.nextRetryAt, snapshot.routeId, snapshot.routeGeneration, routeId, routeGeneration, scheduleRetry]);

  useEffect(() => {
    if (snapshot.status !== 'waiting_retry' || snapshot.nextRetryAt === null) return;
    const update = () => setNow(Date.now());
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [snapshot.status, snapshot.nextRetryAt]);

  return watchListRetryRemainingSeconds(snapshot.nextRetryAt, now);
}
