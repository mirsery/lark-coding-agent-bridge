import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { ClusterView } from "./views/ClusterView";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ClusterView />
  </StrictMode>,
);
