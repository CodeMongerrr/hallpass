import { useEffect, useState } from "react";

// UI owns everything under src/. This is the placeholder shell until the role-aware routes land.
export function App() {
  const [health, setHealth] = useState<string>("checking");
  useEffect(() => {
    fetch("/api/health").then((r) => r.json() as Promise<{ ok: boolean }>).then((j) => setHealth(j.ok ? "api ok" : "api down")).catch(() => setHealth("api down"));
  }, []);
  return (
    <main className="min-h-screen bg-[#ffc41f] p-10 text-[#151515]">
      <h1 className="text-6xl font-extrabold tracking-tight">Hallpass</h1>
      <p className="mt-4 text-lg">{health}</p>
    </main>
  );
}
