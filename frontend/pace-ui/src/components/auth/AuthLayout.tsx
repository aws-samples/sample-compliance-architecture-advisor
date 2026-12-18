interface AuthLayoutProps {
  children: React.ReactNode;
}

export function AuthLayout({ children }: AuthLayoutProps) {
  return (
    <div className="min-h-screen bg-transparent flex items-center justify-center pt-16">
      <div className="flex flex-col items-center">
        <div className="mb-10 flex items-center gap-3">
          <span className="inline-grid place-items-center w-10 h-10 rounded-md bg-[#f5b400] text-[#0b1f3a] font-extrabold text-xl">
            F
          </span>
          <span className="flex items-baseline gap-2">
            <span className="text-base font-semibold tracking-wide text-white/70">
              FORGE
            </span>
            <span className="text-white/30">/</span>
            <span className="text-2xl font-bold text-white">PACE</span>
          </span>
        </div>
        {children}
      </div>
    </div>
  );
}
