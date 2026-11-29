// 生成 locked.pdf：swift packages/io/test/fixtures/locked.swift packages/io/test/fixtures/locked.pdf（macOS 的 PDFKit，AES-128，用户密码 secret）
import Foundation
import PDFKit
import CoreGraphics

// 生成一页有一个方块和一行字的 PDF，用户密码 secret 加密
let url = URL(fileURLWithPath: CommandLine.arguments[1])
var box = CGRect(x: 0, y: 0, width: 200, height: 100)
let data = NSMutableData()
let consumer = CGDataConsumer(data: data as CFMutableData)!
let ctx = CGContext(consumer: consumer, mediaBox: &box, nil)!
ctx.beginPDFPage(nil)
ctx.setFillColor(red: 0.9, green: 0.2, blue: 0.2, alpha: 1)
ctx.fill(CGRect(x: 20, y: 20, width: 60, height: 40))
ctx.endPDFPage()
ctx.closePDF()
let doc = PDFDocument(data: data as Data)!
let ok = doc.write(to: url, withOptions: [.userPasswordOption: "secret", .ownerPasswordOption: "owner"])
print(ok)
