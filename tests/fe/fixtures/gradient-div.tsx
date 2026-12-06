// Lint fixture — deliberately violates anti-slop 1 (gradients/glow/glass).
// Lives under tests/fe/, which the ESLint gate ignores; it exists so
// 02-tokens.test.ts can prove the no-gradients rule fires.
export function GradientFixture() {
  return (
    <>
      <div style={{ background: "linear-gradient(90deg, #f97316, #000)" }} />
      <div className="backdrop-blur-md bg-black/40" />
      <div className="shadow-[0_0_24px_rgba(249,115,22,0.6)]" />
    </>
  );
}
