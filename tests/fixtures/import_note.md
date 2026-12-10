# 容器中的中文预览

## 问题现象

在 Debian 容器中打开中文 HTML 报告时，PDF 预览出现方框。

## 解决与验证

安装 `fonts-noto-cjk` 后重新生成 PDF，用 `pdffonts` 确认中文字体已嵌入。

```bash
apt-get install fonts-noto-cjk
pdffonts report.pdf
```

- [ ] 在演示容器中重复验证
