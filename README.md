# 柜内照明回路的分组试亮与现场交还

所有灯带及电流均为合成刻度。ambient 表示环境光变化，观测 type=contact 不受该变化影响。routes 是旧图中待证的两个候选关系。sameLeads 指共用输出，允许亮度档由灯带型号给定。写入确认和光输出是不同事件。 换线更改共同的装配代次。两条独立回路可用同代次的分别试亮确定，收到实际场景亮态时才确认整键交付。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
