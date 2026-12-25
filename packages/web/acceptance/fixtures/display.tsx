import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import "../../src/index.css";
import { TerminalView } from "../../src/components/TerminalView.tsx";

const host = new URLSearchParams(location.search).get("host")!;
/** The terminal beside a session row, which selects it the way the sidebar does. */
function Fixture() {
  const [selectedAt, setSelectedAt] = useState(1);
  return <div style={{height:"100%", position:"relative"}}>
    <button id="row" style={{position:"absolute", right:0, bottom:0, zIndex:10}} onClick={() => setSelectedAt((n) => n + 1)}>row</button>
    <TerminalView
      entry={entry} session={session} selectedAt={selectedAt}
      clientId="display-test" clientLabel="test" sidebarCollapsed={false}
      onBack={() => {}} onExpandSidebar={() => {}} onEvicted={() => {}} onTakeOver={() => {}}
    />
  </div>;
}
const entry = {id:"test", label:"test", baseUrl:host, token:"display-test"};
const session = {id:"display", agent:"test", label:"Display regression", cwd:"/tmp", pid:1,
  status:"running" as const, exitCode:null, cols:80, rows:24, createdAt:0, lastOutputAt:0};
createRoot(document.getElementById("root")!).render(<Fixture />);
