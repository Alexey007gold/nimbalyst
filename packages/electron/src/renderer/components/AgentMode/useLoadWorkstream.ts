import { useEffect, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  loadSessionChildrenAtom,
  loadSessionDataAtom,
  sessionParentIdDerivedAtom,
  sessionStoreAtom,
} from '../../store/atoms/sessions';
import { workstreamStatesLoadedAtom } from '../../store/atoms/workstreamState';

export function useLoadWorkstream(workstreamId: string, workspacePath: string): void {
  const loadSessionData = useSetAtom(loadSessionDataAtom);
  const loadSessionChildren = useSetAtom(loadSessionChildrenAtom);
  const isSessionLoaded = useAtomValue(sessionStoreAtom(workstreamId)) !== null;
  const sessionParentId = useAtomValue(sessionParentIdDerivedAtom(workstreamId));
  const workstreamStatesLoaded = useAtomValue(workstreamStatesLoadedAtom);
  const childrenLoadedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!workstreamId || !workspacePath || isSessionLoaded) return;
    loadSessionData({ sessionId: workstreamId, workspacePath });
  }, [workstreamId, workspacePath, isSessionLoaded, loadSessionData]);

  useEffect(() => {
    if (!workstreamStatesLoaded) childrenLoadedRef.current.clear();
    if (!workstreamId || !workspacePath || !isSessionLoaded || !workstreamStatesLoaded) return;
    if (sessionParentId !== null || childrenLoadedRef.current.has(workstreamId)) return;
    childrenLoadedRef.current.add(workstreamId);
    loadSessionChildren({ parentSessionId: workstreamId, workspacePath }).then((childIds) => {
      if (childIds === null) childrenLoadedRef.current.delete(workstreamId);
    });
  }, [workstreamId, workspacePath, isSessionLoaded, sessionParentId, workstreamStatesLoaded, loadSessionChildren]);
}
