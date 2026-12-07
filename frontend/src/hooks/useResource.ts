import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "../components/ui";

/** Generation checks prevent late requests from replacing a newer route or filter. */
export function useResource<T>(
  loader: () => Promise<T>,
  dependencies: unknown[] = [],
) {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const generation = useRef(0);
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    const current = ++generation.current;
    setLoading(true);
    try {
      const result = await loaderRef.current();
      if (current !== generation.current) return;
      setData(result);
      setError(undefined);
    } catch (error) {
      if (current === generation.current) setError(errorText(error));
    } finally {
      if (current === generation.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => {
      generation.current++;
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
