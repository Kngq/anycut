// anycut-track: single-object box tracking on macOS with Apple's Vision framework, used by
// electron/main/tracking.ts for text motion tracking.
//
//   anycut-track <width> <height> <x> <y> <w> <h>
//
// The box is normalized (0..1) with a top-left origin, on the FIRST frame. Reads raw BGRA frames
// (width*height*4 bytes each) from stdin until EOF, in tracking order, and writes one line per
// frame to stdout: "x y w h confidence" (normalized, top-left origin). The first frame is the
// reference frame the box was drawn on.
// Exit codes: 2 = bad arguments, 4 = Vision error.

import CoreVideo
import Foundation
import Vision

func fail(_ code: Int32, _ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(code)
}

let args = CommandLine.arguments
guard args.count == 7,
  let width = Int(args[1]), let height = Int(args[2]), width > 0, height > 0,
  let bx = Double(args[3]), let by = Double(args[4]), let bw = Double(args[5]), let bh = Double(args[6]),
  bw > 0, bh > 0
else {
  fail(2, "usage: anycut-track <width> <height> <x> <y> <w> <h>")
}

let frameBytes = width * height * 4
var input = [UInt8](repeating: 0, count: frameBytes)
var pixelBuffer: CVPixelBuffer?
let attrs: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()]
guard CVPixelBufferCreate(nil, width, height, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &pixelBuffer) == kCVReturnSuccess, let frame = pixelBuffer else {
  fail(4, "could not allocate a frame buffer")
}

func readFrame() -> Bool {
  var got = 0
  while got < frameBytes {
    let n = input.withUnsafeMutableBytes { fread($0.baseAddress! + got, 1, frameBytes - got, stdin) }
    if n <= 0 { return false }
    got += n
  }
  CVPixelBufferLockBaseAddress(frame, [])
  let dst = CVPixelBufferGetBaseAddress(frame)!
  let rowBytes = CVPixelBufferGetBytesPerRow(frame)
  input.withUnsafeBytes { src in
    for y in 0..<height { memcpy(dst + y * rowBytes, src.baseAddress! + y * width * 4, width * 4) }
  }
  CVPixelBufferUnlockBaseAddress(frame, [])
  return true
}

func clamp01(_ v: Double) -> Double { min(1, max(0, v)) }

// Vision boxes have a bottom-left origin.
var last = CGRect(x: clamp01(bx), y: clamp01(1 - by - bh), width: bw, height: bh)
var observation = VNDetectedObjectObservation(boundingBox: last)
let sequence = VNSequenceRequestHandler()

while readFrame() {
  let request = VNTrackObjectRequest(detectedObjectObservation: observation)
  request.trackingLevel = .accurate
  var confidence: Double = 0
  do {
    try sequence.perform([request], on: frame)
    if let result = request.results?.first as? VNDetectedObjectObservation {
      observation = result
      last = result.boundingBox
      confidence = Double(result.confidence)
    }
  } catch {
    // A lost track throws; report zero confidence and keep the last box (the caller decides).
    confidence = 0
  }
  let line = String(format: "%.6f %.6f %.6f %.6f %.4f\n", last.origin.x, 1 - last.origin.y - last.height, last.width, last.height, confidence)
  FileHandle.standardOutput.write(line.data(using: .utf8)!)
}
