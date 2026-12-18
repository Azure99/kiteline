import { useEffect, useState } from "react";

export function useResourceRetry(): number {
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const recovered = (): void => setRevision((value) => value + 1);

    window.addEventListener("kiteline:connected", recovered);

    return () => window.removeEventListener("kiteline:connected", recovered);
  }, []);

  return revision;
}
