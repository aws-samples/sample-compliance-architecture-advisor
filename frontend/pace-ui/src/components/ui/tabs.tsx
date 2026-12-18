import { useState, type ReactNode } from 'react';

export interface TabDef {
  id: string;
  label: string;
  icon?: ReactNode;
  content: ReactNode;
}

interface TabsProps {
  tabs: TabDef[];
  defaultTab?: string;
}

export function Tabs({ tabs, defaultTab }: TabsProps) {
  const [active, setActive] = useState(defaultTab ?? tabs[0]?.id);
  const activeTab = tabs.find((t) => t.id === active) ?? tabs[0];

  return (
    <div>
      {/* Tab bar */}
      <div
        role="tablist"
        className="flex flex-wrap gap-1 border-b border-white/10 mb-6"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTab?.id;
          return (
            <button
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              onClick={() => setActive(tab.id)}
              className={`
                inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium
                border-b-2 -mb-px transition-colors
                ${
                  isActive
                    ? 'border-[#f5b400] text-white'
                    : 'border-transparent text-white/50 hover:text-white/80 hover:border-white/20'
                }
              `}
            >
              {tab.icon}
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Active panel */}
      <div role="tabpanel">{activeTab?.content}</div>
    </div>
  );
}
