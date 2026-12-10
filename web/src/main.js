import { createApp } from "vue";
import App from "./App.vue";
import "./style.css";
import { startMemoryStatusBridge } from "./bridge.js";
import { installBackground } from "./background.js";
import { installTheme } from "./theme.js";

// 主题先于挂载生效，避免首帧闪白
installTheme();
createApp(App).mount("#app");

// 向宿主（DSH）推送记忆库服务状态，供侧边栏状态灯显示
startMemoryStatusBridge();

// 跟随 DSH 壁纸：本页是跨源 iframe，只能自己读状态自己画（见 background.js）
installBackground();
