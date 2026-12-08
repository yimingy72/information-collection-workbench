import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../components/ui";

/**
 * Generation checks prevent late requests from replacing a newer route or
 * filter. In-flight requests are also aborted so navigation does not keep
 * expensive list/detail queries running.
 */
export function useResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  dependencies: unknown[] = [],
) {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async (options: { silent?: boolean } = {}) => {
    const current = ++generation.current;
    controller.current?.abort();
    const next = new AbortController();
    controller.current = next;
    if (!options.silent) setLoading(true);
    try {
      const result = await loaderRef.current(next.signal);
      if (current !== generation.current || next.signal.aborted) return;
      setData(result);
      setError(undefined);
    } catch (error) {
      if (current !== generation.current || next.signal.aborted) return;
      // A cancelled request is not a user-visible failure. Callers that
      // navigate away will start a new generation in the effect below.
      if (error instanceof DOMException && error.name === "AbortError") return;
      setError(errorText(error));
    } finally {
      if (current === generation.current && !next.signal.aborted)
        setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    return () => {
      generation.current++;
      controller.current?.abort();
    };
  }, dependencies);

  return { data, setData, error, loading, reload };
}

export function useDebounce<T>(value: T, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}
