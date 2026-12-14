import { createRoot } from "react-dom/client";
import DemoApp from "./app/demo/App";
import "./styles/index.css";

createRoot(document.getElementById("root")!).render(<DemoApp />);
