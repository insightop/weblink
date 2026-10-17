import { createApp } from "vue";
import App from "./App.vue";
import "@weblink/tokens/index.css";

// 注意：serialkit 自己的 tokens.css / base.css 由 App.vue 引入，
// 以便「独立运行」与「被 apps/web 嵌入」两条路径都生效，此处不要重复引入。

createApp(App).mount("#app");
