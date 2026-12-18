// The variables a request sees (by scope, from the backend) for `{{var}}` highlighting, hover
// and completion. Fetched again when the request's own variables, the environment or the
// collection change.
import { useEffect, useMemo, useState } from "react";
import { apiBackend } from "../../services/apiBackend";
import type { ApiScopeVars } from "../../types/api";
import { stableStringify, type Json } from "../../utils/apiJson";
import { buildVarIndex, type VarIndex } from "../../utils/apiVars";
import { useApiPane } from "./context";

/**
 * `path`: the request (or "" for the collection level); `doc`: its unsaved content (only its
 * variables matter); `bump`: changes after a send (scripts and actions set runtime variables).
 */
export function useRequestVars(path: string, doc: Json | null, bump = 0): VarIndex {
  const { root, environment, diskVersion } = useApiPane();
  const [scopes, setScopes] = useState<ApiScopeVars[] | null>(null);
  const runtime = (doc?.runtime as Json | undefined)?.variables;
  const ownVars = useMemo(() => stableStringify(runtime ?? null), [runtime]);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      void apiBackend
        .variables({ root, path, item: path && doc ? doc : undefined, environment: environment || undefined })
        .then((s) => live && setScopes(s))
        .catch(() => undefined);
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, path, environment, diskVersion, ownVars, bump, doc === null]);
  return useMemo(() => buildVarIndex(scopes), [scopes]);
}
