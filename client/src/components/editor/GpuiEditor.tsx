/**
 * The editor: GPUI flow-studio (Rust compiled to WASM) in a full-viewport
 * iframe. This component only hosts it. It builds the bridge the studio talks
 * to (lib/gpuiBridge) for the current URL and puts it on
 * window.__FLOW_BRIDGE_HOST__. The studio's page (public/studio/index.html)
 * wraps that in an adapter made of its own window's types and gives the WASM
 * the adapter as its window.__FLOW_BRIDGE__: objects from this window fail the
 * `instanceof` checks the WASM side makes, because the iframe is another realm.
 *
 * GPUI owns one top-level window per page, so a different document means a
 * fresh iframe (the key changes). A save that moves the URL to the new flow's
 * id keeps the iframe: the studio is already showing that flow.
 */
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { getSharedWorkerClient } from '../../hooks/useLocalExecutor';
import { continuesSession, createFlowBridge, routeIdentity, type BridgeWorker, type FlowBridgeSession, type StudioRoute } from '../../lib/gpuiBridge';

const SERVER_URL = import.meta.env.VITE_SERVER_URL || '';
const STUDIO_URL = import.meta.env.BASE_URL + 'studio/index.html';

interface Session {
  key: number;
  identity: string;
  bridge: FlowBridgeSession;
}

export function GpuiEditor() {
  const { flowId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  const route: StudioRoute = { flowId: flowId ?? null, example: searchParams.get('example'), tool: searchParams.get('tool') };
  const sessionRef = useRef<Session | null>(null);
  const current = sessionRef.current;
  if (current && continuesSession({ identity: current.identity, flowId: current.bridge.currentFlowId() }, route)) {
    current.identity = routeIdentity(route);
  } else {
    const baseTitle = document.title;
    sessionRef.current = {
      key: (current?.key ?? 0) + 1,
      identity: routeIdentity(route),
      bridge: createFlowBridge(route, {
        serverUrl: SERVER_URL,
        navigate: (path, options) => navigateRef.current(path, options),
        getWorker: () => getSharedWorkerClient() as unknown as BridgeWorker,
        loginUrl: () => (import.meta.env.VITE_SCHEMATI_URL || 'https://schemati.test') + '/login?redirect=' + encodeURIComponent(window.location.href),
        onMeta: ({ name, dirty }) => {
          document.title = (dirty ? '• ' : '') + (name || 'Untitled flow') + ' · ' + baseTitle;
        },
      }),
    };
  }
  const session = sessionRef.current!;

  // Before paint, so the bridge is in place however early the iframe asks for it.
  useLayoutEffect(() => {
    window.__FLOW_BRIDGE_HOST__ = session.bridge;
    return () => {
      if (window.__FLOW_BRIDGE_HOST__ === session.bridge) delete window.__FLOW_BRIDGE_HOST__;
    };
  }, [session.bridge]);

  useEffect(() => {
    const title = document.title;
    return () => {
      document.title = title;
    };
  }, []);

  return (
    <div className="w-screen h-screen bg-[#111112] overflow-hidden">
      <iframe
        key={session.key}
        src={STUDIO_URL}
        title="Flow Studio"
        className="w-full h-full border-0 block"
        allow="clipboard-read; clipboard-write"
      />
    </div>
  );
}

export default GpuiEditor;
