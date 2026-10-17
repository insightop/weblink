<script setup lang="ts">
// 全局设计令牌与基础样式放在这里，而不是 main.ts，这样「独立运行」和
// 「被 apps/web 通过 index.ts 嵌入」两条路径都能拿到样式。
// main.ts 只 import App.vue，因此无需重复引入。
import "./styles/tokens.css";
import "./styles/base.css";
import SerialConsolePage from "../features/serialConsole/views/SerialConsolePage.vue";
</script>

<template>
  <div class="serial-kit">
    <SerialConsolePage />
  </div>
</template>
