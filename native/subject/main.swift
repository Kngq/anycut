// anycut-subject: pick any subject with clicks, cut it out and follow it through a clip. Used by
// electron/main/subject.ts. Needs macOS 15 and the EdgeTAM model files (downloaded once).
//
//   anycut-subject prepare <models>
//     Compiles the downloaded .mlpackage files in <models> to .mlmodelc next to them.
//   anycut-subject pick <models> <width> <height>
//     Reads one raw BGRA frame from stdin, then one request per line; answers each with one 8-bit
//     mask (width*height bytes, 255 = selected). A request is a list of clicks, oldest first:
//     "a:x,y" adds the thing at that point (0..1, top-left origin), "s:x,y" takes it away again.
//     "ap:x,y" and "sp:x,y" mean only the part under the point: a face, a hand, a shirt, a sticker.
//     "ao:x,y,x,y,..." is a rough outline drawn around something: adds what is inside it.
//     "so:x,y,x,y,..." takes away everything inside the outline.
//   anycut-subject follow <models> <width> <height> <click> [<click> ...]
//     Reads raw BGRA frames until EOF, in tracking order. The clicks select on the FIRST frame.
//     Writes one mask per frame: the selection, wherever it has moved to.
// Exit codes: 2 = bad arguments, 3 = macOS too old, 4 = Vision or Core ML error, 5 = nothing
// selected.
//
// Three networks share the work:
//   - EdgeTAM (Meta, Apache-2.0; Core ML conversion by Ahmad Yar) segments whatever is under a
//     click and follows it. It remembers the subject from the first frame and the latest frames,
//     so it survives things passing in front, turning round and leaving the picture.
//   - Apple's person masks: a click on a person selects the whole person, not just the shirt.
//   - Apple's foreground masks: EdgeTAM's masks are 256 x 256 for the whole frame, so where the
//     two agree, the outline comes from a foreground mask of a close-up of the subject.
// Which cells of the picture belong to the subject is decided on a coarse grid; only the final
// mask is computed at full size.

import Accelerate
import CoreML
import CoreVideo
import Foundation
import Vision

func fail(_ code: Int32, _ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(code)
}

// Core ML prints diagnostics to stdout. The masks get the real one; everything else goes to stderr.
let maskOut = fdopen(dup(1), "w")!
dup2(2, 1)

let args = CommandLine.arguments
let usage = "usage: anycut-subject prepare <models> | pick|follow <models> <width> <height> [<click> ...]"
guard args.count >= 3 else { fail(2, usage) }
guard #available(macOS 15.0, *) else { fail(3, "Picking a subject needs macOS 15 or later") }
let modelDir = URL(fileURLWithPath: args[2], isDirectory: true)
let modelNames = ["EdgeTAMVideoImageEncoder", "EdgeTAMVideoInitializer", "EdgeTAMVideoMemoryEncoder", "EdgeTAMVideoPropagator"]

if args[1] == "prepare" {
  for name in modelNames {
    do {
      let compiled = try MLModel.compileModel(at: modelDir.appendingPathComponent("\(name).mlpackage"))
      let dest = modelDir.appendingPathComponent("\(name).mlmodelc")
      _ = try FileManager.default.replaceItemAt(dest, withItemAt: compiled)
    } catch { fail(4, "Could not prepare \(name): \(error.localizedDescription)") }
  }
  exit(0)
}

guard args.count >= 5, args[1] == "pick" || args[1] == "follow",
  let widthArg = Int(args[3]), let heightArg = Int(args[4]), widthArg > 0, heightArg > 0
else { fail(2, usage) }
let W = widthArg
let H = heightArg

typealias Bytes = [UInt8]

struct Box {
  var x0: Int, y0: Int, x1: Int, y1: Int  // x1/y1 exclusive
  var w: Int { x1 - x0 }
  var h: Int { y1 - y0 }
}

// ---- The coarse grid decisions are made on --------------------------------------------------

/// Grid cell size in pixels: the long side is about 320 cells.
let cell = max(1, Int((Double(max(W, H)) / 320).rounded()))
let GW = (W + cell - 1) / cell
let GH = (H + cell - 1) / cell

func count(_ m: Bytes) -> Int { m.reduce(0) { $0 + ($1 != 0 ? 1 : 0) } }

func overlap(_ a: Bytes, _ b: Bytes) -> Int {
  var n = 0
  for i in 0..<a.count where a[i] != 0 && b[i] != 0 { n += 1 }
  return n
}

func iou(_ a: Bytes, _ b: Bytes) -> Double {
  var inter = 0, union = 0
  for i in 0..<a.count {
    if a[i] != 0 && b[i] != 0 { inter += 1 }
    if a[i] != 0 || b[i] != 0 { union += 1 }
  }
  return union == 0 ? 0 : Double(inter) / Double(union)
}

func bounds(_ m: Bytes) -> Box? {
  var b = Box(x0: GW, y0: GH, x1: 0, y1: 0)
  for y in 0..<GH {
    for x in 0..<GW where m[y * GW + x] != 0 {
      b.x0 = min(b.x0, x); b.x1 = max(b.x1, x + 1)
      b.y0 = min(b.y0, y); b.y1 = max(b.y1, y + 1)
    }
  }
  return b.x1 > b.x0 ? b : nil
}

/// Grows (r > 0) or shrinks (r < 0) a grid mask by |r| cells (square brush, one pass per axis).
func grow(_ m: Bytes, _ r: Int) -> Bytes {
  if r == 0 { return m }
  let on: UInt8 = r > 0 ? 1 : 0  // the value that spreads
  let n = abs(r)
  var a = Bytes(repeating: 1 - on, count: m.count)
  for y in 0..<GH {
    for x in 0..<GW where (m[y * GW + x] != 0 ? 1 : 0) == on {
      for k in max(0, x - n)...min(GW - 1, x + n) { a[y * GW + k] = on }
    }
  }
  var b = Bytes(repeating: 1 - on, count: m.count)
  for y in 0..<GH {
    for x in 0..<GW where a[y * GW + x] == on {
      for k in max(0, y - n)...min(GH - 1, y + n) { b[k * GW + x] = on }
    }
  }
  return b
}

/// Connected pieces of a grid mask.
func pieces(_ m: Bytes) -> [Bytes] {
  var seen = Bytes(repeating: 0, count: m.count)
  var out: [Bytes] = []
  var stack: [Int] = []
  for s in 0..<m.count where m[s] != 0 && seen[s] == 0 {
    var piece = Bytes(repeating: 0, count: m.count)
    seen[s] = 1
    stack.append(s)
    while let i = stack.popLast() {
      piece[i] = 1
      let x = i % GW, y = i / GW
      if x > 0, m[i - 1] != 0, seen[i - 1] == 0 { seen[i - 1] = 1; stack.append(i - 1) }
      if x < GW - 1, m[i + 1] != 0, seen[i + 1] == 0 { seen[i + 1] = 1; stack.append(i + 1) }
      if y > 0, m[i - GW] != 0, seen[i - GW] == 0 { seen[i - GW] = 1; stack.append(i - GW) }
      if y < GH - 1, m[i + GW] != 0, seen[i + GW] == 0 { seen[i + GW] = 1; stack.append(i + GW) }
    }
    out.append(piece)
  }
  return out
}

func both(_ a: Bytes, _ b: Bytes) -> Bytes { zip(a, b).map { $0 != 0 && $1 != 0 ? 1 : 0 } }
func either(_ a: Bytes, _ b: Bytes) -> Bytes { zip(a, b).map { $0 != 0 || $1 != 0 ? 1 : 0 } }
func minus(_ a: Bytes, _ b: Bytes) -> Bytes { zip(a, b).map { $0 != 0 && $1 == 0 ? 1 : 0 } }

// ---- Full-size masks ------------------------------------------------------------------------

/// A mask at frame resolution (0...255) that only covers `box`; it is zero elsewhere.
struct Mask {
  var box: Box
  var px: Bytes

  /// The mask on the grid: cells whose centre pixel is at least half on.
  func grid() -> Bytes {
    var g = Bytes(repeating: 0, count: GW * GH)
    for gy in (box.y0 / cell)..<min(GH, (box.y1 + cell - 1) / cell) {
      let y = min(H - 1, gy * cell + cell / 2)
      if y < box.y0 || y >= box.y1 { continue }
      for gx in (box.x0 / cell)..<min(GW, (box.x1 + cell - 1) / cell) {
        let x = min(W - 1, gx * cell + cell / 2)
        if x < box.x0 || x >= box.x1 { continue }
        if px[(y - box.y0) * box.w + x - box.x0] > 127 { g[gy * GW + gx] = 1 }
      }
    }
    return g
  }
}

let wholeFrame = Box(x0: 0, y0: 0, x1: W, y1: H)

/// A pixel square around a centre, kept inside the frame (it shrinks only if the frame is smaller).
func square(_ cx: Double, _ cy: Double, _ side: Double) -> Box {
  let w = min(W, max(64, Int(side))) & ~1
  let h = min(H, max(64, Int(side))) & ~1
  let x0 = min(max(0, Int(cx) - w / 2), W - w)
  let y0 = min(max(0, Int(cy) - h / 2), H - h)
  return Box(x0: x0, y0: y0, x1: x0 + w, y1: y0 + h)
}

/// The square to look at a subject in, from its grid bounds: some surroundings on every side.
func viewOf(_ b: Box, _ pad: Double) -> Box {
  let side = Double(max(b.w, b.h) * cell) * pad
  return square(Double((b.x0 + b.x1) * cell) / 2, Double((b.y0 + b.y1) * cell) / 2, max(side, Double(min(W, H)) * 0.2))
}

// ---- Vision ---------------------------------------------------------------------------------

@available(macOS 15.0, *)
final class Frame {
  let bgra: Bytes
  init(_ bgra: Bytes) { self.bgra = bgra }

  private func buffer(_ b: Box) -> CVPixelBuffer {
    var out: CVPixelBuffer?
    let attrs: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()]
    guard CVPixelBufferCreate(nil, b.w, b.h, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &out) == kCVReturnSuccess, let buf = out else { fail(4, "could not allocate a frame buffer") }
    CVPixelBufferLockBaseAddress(buf, [])
    let dst = CVPixelBufferGetBaseAddress(buf)!
    let row = CVPixelBufferGetBytesPerRow(buf)
    bgra.withUnsafeBytes { src in
      for y in 0..<b.h { memcpy(dst + y * row, src.baseAddress! + ((b.y0 + y) * W + b.x0) * 4, b.w * 4) }
    }
    CVPixelBufferUnlockBaseAddress(buf, [])
    return buf
  }

  private func masks(_ request: VNImageBasedRequest, _ box: Box) -> [Mask] {
    autoreleasepool {
      let handler = VNImageRequestHandler(cvPixelBuffer: buffer(box), options: [:])
      do {
        try handler.perform([request])
        guard let r = request.results?.first as? VNInstanceMaskObservation else { return [] }
        return try r.allInstances.map { i in
          let m = try r.generateScaledMaskForImage(forInstances: IndexSet(integer: i), from: handler)
          CVPixelBufferLockBaseAddress(m, .readOnly)
          defer { CVPixelBufferUnlockBaseAddress(m, .readOnly) }
          let mw = CVPixelBufferGetWidth(m), mh = CVPixelBufferGetHeight(m)
          let row = CVPixelBufferGetBytesPerRow(m)
          let base = CVPixelBufferGetBaseAddress(m)!
          guard CVPixelBufferGetPixelFormatType(m) == kCVPixelFormatType_OneComponent32Float, mw == box.w, mh == box.h else { fail(4, "Vision returned an unexpected mask format") }
          var px = Bytes(repeating: 0, count: mw * mh)
          px.withUnsafeMutableBufferPointer { out in
            for y in 0..<mh {
              let src = (base + y * row).assumingMemoryBound(to: Float.self)
              for x in 0..<mw { out[y * mw + x] = UInt8(max(0, min(255, src[x] * 255 + 0.5))) }
            }
          }
          return Mask(box: box, px: px)
        }
      } catch {
        fail(4, "Vision: \(error.localizedDescription)")
      }
    }
  }

  /// Rough outlines (pixels) of a face or hand, as detected by Vision.
  struct BodyPart {
    let area: Bytes  // grid
    let inside: [(Double, Double)]  // points surely on it, 0...1
  }

  private func detect(_ requests: [VNRequest]) {
    let handler = VNImageRequestHandler(cvPixelBuffer: buffer(wholeFrame), options: [:])
    do { try handler.perform(requests) } catch { fail(4, "Vision: \(error.localizedDescription)") }
  }

  /// Faces from hairline to chin.
  lazy var faces: [BodyPart] = autoreleasepool {
    let r = VNDetectFaceRectanglesRequest()
    detect([r])
    return (r.results ?? []).map { face in
      let b = face.boundingBox
      let cx = Double(b.midX), w = Double(b.width), h = Double(b.height)
      let top = 1 - Double(b.maxY) - h * 0.12, bottom = 1 - Double(b.minY) + h * 0.04
      let cy = (top + bottom) / 2, rx = w * 0.5, ry = (bottom - top) / 2
      let turn = face.roll?.doubleValue ?? 0
      var g = Bytes(repeating: 0, count: GW * GH)
      for y in 0..<GH {
        for x in 0..<GW {
          let dx = ((Double(x) + 0.5) / Double(GW) - cx) * Double(W), dy = ((Double(y) + 0.5) / Double(GH) - cy) * Double(H)
          let u = dx * cos(turn) - dy * sin(turn), v = dx * sin(turn) + dy * cos(turn)
          if pow(u / (rx * Double(W)), 2) + pow(v / (ry * Double(H)), 2) <= 1 { g[y * GW + x] = 1 }
        }
      }
      let spots = [(0.0, 0.0), (0.45, 0.1), (-0.45, 0.1), (0, -0.55), (0.3, 0.4), (-0.3, 0.4)]
      return BodyPart(area: g, inside: spots.map { (cx + $0.0 * rx, cy + $0.1 * ry) })
    }
  }

  /// Hands up to the wrist: thick lines along the fingers and across the palm.
  lazy var hands: [BodyPart] = autoreleasepool {
    let r = VNDetectHumanHandPoseRequest()
    r.maximumHandCount = 6
    detect([r])
    return (r.results ?? []).compactMap { hand in
      guard let all = try? hand.recognizedPoints(.all) else { return nil }
      let at = { (n: VNHumanHandPoseObservation.JointName) -> (Double, Double)? in
        guard let p = all[n], p.confidence > 0.3 else { return nil }
        return (Double(p.location.x) * Double(W), (1 - Double(p.location.y)) * Double(H))
      }
      let fingers: [[VNHumanHandPoseObservation.JointName]] = [
        [.wrist, .thumbCMC, .thumbMP, .thumbIP, .thumbTip], [.wrist, .indexMCP, .indexPIP, .indexDIP, .indexTip], [.wrist, .middleMCP, .middlePIP, .middleDIP, .middleTip],
        [.wrist, .ringMCP, .ringPIP, .ringDIP, .ringTip], [.wrist, .littleMCP, .littlePIP, .littleDIP, .littleTip], [.thumbMP, .indexMCP, .middleMCP, .ringMCP, .littleMCP],
      ]
      let lines = fingers.map { $0.compactMap(at) }.filter { $0.count > 1 }
      let points = lines.flatMap { $0 }
      guard points.count >= 8 else { return nil }
      // A finger is about a quarter as thick as the palm is long.
      let palm: Double
      if let a = at(.wrist), let b = at(.middleMCP) { palm = hypot(a.0 - b.0, a.1 - b.1) } else {
        palm = 0.5 * max(points.map(\.0).max()! - points.map(\.0).min()!, points.map(\.1).max()! - points.map(\.1).min()!)
      }
      let reach = max(Double(cell), palm * 0.24)
      var g = Bytes(repeating: 0, count: GW * GH)
      for y in 0..<GH {
        for x in 0..<GW {
          let px = (Double(x) + 0.5) * Double(cell), py = (Double(y) + 0.5) * Double(cell)
          search: for l in lines {
            for (a, b) in zip(l, l.dropFirst()) {
              let vx = b.0 - a.0, vy = b.1 - a.1
              let t = max(0, min(1, ((px - a.0) * vx + (py - a.1) * vy) / max(1e-6, vx * vx + vy * vy)))
              if hypot(px - a.0 - t * vx, py - a.1 - t * vy) <= reach { g[y * GW + x] = 1; break search }
            }
          }
        }
      }
      // Fill the gaps between fingers that lie close together, like in a fist.
      let gap = max(1, Int(reach / Double(cell)))
      g = grow(grow(g, gap), -gap)
      let names: [VNHumanHandPoseObservation.JointName] = [.middleMCP, .indexMCP, .littleMCP, .thumbMP, .indexPIP, .middlePIP]
      return BodyPart(area: g, inside: names.compactMap(at).map { ($0.0 / Double(W), $0.1 / Double(H)) })
    }
  }

  func foreground(in box: Box) -> [Mask] { masks(VNGenerateForegroundInstanceMaskRequest(), box) }

  struct Person {
    let mask: Mask
    let grid: Bytes
  }
  lazy var people: [Person] = masks(VNGeneratePersonInstanceMaskRequest(), wholeFrame).compactMap {
    let g = $0.grid()
    return count(g) * 400 > GW * GH ? Person(mask: $0, grid: g) : nil
  }
  func everyone(except i: Int? = nil) -> Bytes {
    people.enumerated().reduce(Bytes(repeating: 0, count: GW * GH)) { $1.offset == i ? $0 : either($0, $1.element.grid) }
  }

}

/// Colours under a mask, as a share of each of 512 bins.
func palette(_ bgra: Bytes, _ g: Bytes) -> [Float] {
  var h = [Float](repeating: 0, count: 512), n: Float = 0
  for y in 0..<GH {
    for x in 0..<GW where g[y * GW + x] != 0 {
      let i = (min(H - 1, y * cell + cell / 2) * W + min(W - 1, x * cell + cell / 2)) * 4
      h[Int(bgra[i] >> 5) << 6 | Int(bgra[i + 1] >> 5) << 3 | Int(bgra[i + 2] >> 5)] += 1; n += 1
    }
  }
  return h.map { $0 / max(1, n) }
}
/// 0 (nothing in common) ... 1 (the same colours).
func alike(_ a: [Float], _ b: [Float]) -> Double { Double(zip(a, b).reduce(Float(0)) { $0 + ($1.0 * $1.1).squareRoot() }) }

// ---- EdgeTAM --------------------------------------------------------------------------------

/// Copies a Core ML array (half or single precision, any stride) to floats, row by row.
@available(macOS 15.0, *)
func floats(_ a: MLMultiArray) -> [Float] {
  let shape = a.shape.map(\.intValue), strides = a.strides.map(\.intValue)
  let n = shape.last ?? 1
  var out = [Float](repeating: 0, count: a.count)
  guard strides.last == 1 || n == 1 else { fail(4, "unexpected model output layout") }
  a.withUnsafeBytes { raw in
    out.withUnsafeMutableBufferPointer { dst in
      for row in 0..<(a.count / n) {
        var rest = row, offset = 0
        for d in stride(from: shape.count - 2, through: 0, by: -1) { offset += rest % shape[d] * strides[d]; rest /= shape[d] }
        if a.dataType == .float16 {
          var src = vImage_Buffer(data: UnsafeMutableRawPointer(mutating: raw.baseAddress! + offset * 2), height: 1, width: vImagePixelCount(n), rowBytes: n * 2)
          var to = vImage_Buffer(data: dst.baseAddress! + row * n, height: 1, width: vImagePixelCount(n), rowBytes: n * 4)
          vImageConvert_Planar16FtoPlanarF(&src, &to, 0)
        } else {
          memcpy(dst.baseAddress! + row * n, raw.baseAddress! + offset * 4, n * 4)
        }
      }
    }
  }
  return out
}

@available(macOS 15.0, *)
func array(_ shape: [Int], _ v: [Float]) -> MLMultiArray {
  guard let a = try? MLMultiArray(shape: shape.map { NSNumber(value: $0) }, dataType: .float16) else { fail(4, "out of memory") }
  a.withUnsafeMutableBytes { raw, _ in
    v.withUnsafeBufferPointer { p in
      var src = vImage_Buffer(data: UnsafeMutableRawPointer(mutating: p.baseAddress!), height: 1, width: vImagePixelCount(v.count), rowBytes: v.count * 4)
      var dst = vImage_Buffer(data: raw.baseAddress!, height: 1, width: vImagePixelCount(v.count), rowBytes: v.count * 2)
      vImageConvert_PlanarFtoPlanar16F(&src, &dst, 0)
    }
  }
  return a
}

@available(macOS 15.0, *)
final class EdgeTAM {
  typealias Features = MLFeatureProvider
  static let side = 1024  // network input
  static let low = 256  // mask output
  private let encoder, initializer, memorizer, propagator: MLModel

  init() {
    let config = MLModelConfiguration()
    // Parts of the models don't compile for the Neural Engine; the GPU runs all of them.
    config.computeUnits = .cpuAndGPU
    let load = { (name: String) -> MLModel in
      do { return try MLModel(contentsOf: modelDir.appendingPathComponent("\(name).mlmodelc"), configuration: config) } catch { fail(4, "Could not load \(name): \(error.localizedDescription)") }
    }
    encoder = load(modelNames[0]); initializer = load(modelNames[1]); memorizer = load(modelNames[2]); propagator = load(modelNames[3])
  }

  private func run(_ m: MLModel, _ inputs: [String: Any]) -> Features {
    do { return try m.prediction(from: MLDictionaryFeatureProvider(dictionary: inputs)) } catch { fail(4, "Core ML: \(error.localizedDescription)") }
  }
  private static func get(_ f: Features, _ name: String) -> MLMultiArray {
    guard let a = f.featureValue(for: name)?.multiArrayValue else { fail(4, "the model has no output \(name)") }
    return a
  }

  /// `box`: only this part of the frame, filling the network's view.
  func encode(_ bgra: Bytes, _ box: Box = wholeFrame) -> Features {
    var out: CVPixelBuffer?
    let attrs: [String: Any] = [kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any]()]
    guard CVPixelBufferCreate(nil, Self.side, Self.side, kCVPixelFormatType_32BGRA, attrs as CFDictionary, &out) == kCVReturnSuccess, let buf = out else { fail(4, "could not allocate a frame buffer") }
    CVPixelBufferLockBaseAddress(buf, [])
    bgra.withUnsafeBytes { p in
      var src = vImage_Buffer(data: UnsafeMutableRawPointer(mutating: p.baseAddress! + (box.y0 * W + box.x0) * 4), height: vImagePixelCount(box.h), width: vImagePixelCount(box.w), rowBytes: W * 4)
      var dst = vImage_Buffer(data: CVPixelBufferGetBaseAddress(buf)!, height: vImagePixelCount(Self.side), width: vImagePixelCount(Self.side), rowBytes: CVPixelBufferGetBytesPerRow(buf))
      vImageScale_ARGB8888(&src, &dst, nil, vImage_Flags(kvImageNoFlags))
    }
    CVPixelBufferUnlockBaseAddress(buf, [])
    return run(encoder, ["image": MLFeatureValue(pixelBuffer: buf)])
  }

  struct Guess {
    let logits: [Float]  // low x low, > 0 = subject
    let quality: Float
    let pointer: [Float]
  }

  /// What is at a point (0...1)?
  func at(_ x: Double, _ y: Double, _ f: Features) -> Guess {
    guard let label = try? MLMultiArray(shape: [1, 1], dataType: .int32) else { fail(4, "out of memory") }
    label[0] = 1
    let r = run(initializer, [
      "initial_vision_features": Self.get(f, "initial_vision_features"), "high_res_feature_0": Self.get(f, "high_res_feature_0"), "high_res_feature_1": Self.get(f, "high_res_feature_1"),
      "point_coords": array([1, 1, 2], [Float(x) * Float(Self.side), Float(y) * Float(Self.side)]), "point_labels": label,
    ])
    return Guess(logits: floats(Self.get(r, "low_res_mask")), quality: floats(Self.get(r, "best_iou"))[0], pointer: floats(Self.get(r, "object_pointer")))
  }

  /// One frame the tracker remembers.
  struct Memory {
    let features: [Float]  // 512 x 64
    let positions: [Float]
  }

  /// Follows one subject. The bank layout is SAM 2's: the first frame (never forgotten), then up
  /// to six recent frames, and up to sixteen "pointers" (summaries of what the subject looks like).
  final class Track {
    private let net: EdgeTAM
    private let first: Memory
    private var firstPointer: [Float]?
    private let when: [Float]  // 7 x 64: how long ago a memory is from
    private var recent: [Memory] = []  // oldest first
    private var pointers: [[Float]] = []  // newest first
    static let tokens = 512, dim = 64, slots = 7, pointerSlots = 16

    /// `mask`: the selection on the first frame, W x H. `pointer`: from the click, if what
    /// EdgeTAM saw there is that selection.
    init(_ net: EdgeTAM, _ f: Features, mask: Bytes, pointer: [Float]?) {
      self.net = net
      let n = EdgeTAM.side
      var small = Bytes(repeating: 0, count: n * n)
      mask.withUnsafeBytes { p in
        small.withUnsafeMutableBytes { q in
          var src = vImage_Buffer(data: UnsafeMutableRawPointer(mutating: p.baseAddress!), height: vImagePixelCount(H), width: vImagePixelCount(W), rowBytes: W)
          var dst = vImage_Buffer(data: q.baseAddress!, height: vImagePixelCount(n), width: vImagePixelCount(n), rowBytes: n)
          vImageScale_Planar8(&src, &dst, nil, vImage_Flags(kvImageNoFlags))
        }
      }
      let r = net.run(net.memorizer, [
        "raw_vision_features": EdgeTAM.get(f, "raw_vision_features"),
        "high_res_mask": array([1, 1, n, n], small.map { $0 > 127 ? 10 : -10 }), "object_score": array([1, 1], [10]),
      ])
      first = Memory(features: floats(EdgeTAM.get(r, "memory_features")), positions: floats(EdgeTAM.get(r, "memory_positions")))
      when = floats(EdgeTAM.get(r, "temporal_positions"))
      firstPointer = pointer
      if pointer == nil { firstPointer = floats(EdgeTAM.get(propagate(f), "object_pointer")) }
    }

    private func propagate(_ f: Features) -> Features {
      let block = Self.tokens * Self.dim
      var bank = [Float](repeating: 0, count: Self.slots * block), places = bank
      var bias = [Float](repeating: -10000, count: Self.slots * Self.tokens + Self.pointerSlots * 4)
      let put = { (slot: Int, m: Memory, age: Int) in
        let row = age == 0 ? Self.slots - 1 : age - 1  // the first frame has its own row
        for i in 0..<block {
          bank[slot * block + i] = m.features[i]
          places[slot * block + i] = m.positions[i] + self.when[row * Self.dim + i % Self.dim]
        }
        for i in 0..<Self.tokens { bias[slot * Self.tokens + i] = 0 }
      }
      put(0, first, 0)
      for (i, m) in recent.enumerated() { put(i + 1, m, recent.count - i) }
      var known = [Float](repeating: 0, count: Self.pointerSlots * 256)
      for (i, p) in ((firstPointer.map { [$0] } ?? []) + pointers).enumerated() {
        known.replaceSubrange(i * 256..<(i + 1) * 256, with: p)
        for k in 0..<4 { bias[Self.slots * Self.tokens + i * 4 + k] = 0 }
      }
      return net.run(net.propagator, [
        "raw_vision_features": EdgeTAM.get(f, "raw_vision_features"), "high_res_feature_0": EdgeTAM.get(f, "high_res_feature_0"), "high_res_feature_1": EdgeTAM.get(f, "high_res_feature_1"),
        "spatial_bank": array([1, Self.slots, Self.tokens, Self.dim], bank), "spatial_positions": array([1, Self.slots, Self.tokens, Self.dim], places),
        "pointer_bank": array([1, Self.pointerSlots, 256], known), "attention_bias": array([1, 1, 1, bias.count], bias),
        "rotary_weight": array([1, Self.slots * 256], [Float](repeating: 1, count: Self.slots * 256)),
      ])
    }

    struct Found {
      let logits: [Float]
      let score: Float  // is it in the picture at all?
      let quality: Float  // how good is the mask (0...1)?
      fileprivate let raw: Features
    }

    /// Where the subject is in the next frame.
    func find(_ f: Features) -> Found {
      let r = propagate(f)
      return Found(logits: floats(EdgeTAM.get(r, "low_res_mask")), score: floats(EdgeTAM.get(r, "object_score"))[0], quality: floats(EdgeTAM.get(r, "best_iou"))[0], raw: r)
    }

    /// Only call this for frames where the subject was surely found: while it is hidden the
    /// memory keeps what it looked like, so it is recognised when it comes back.
    func remember(_ found: Found) {
      let r = found.raw
      recent.append(Memory(features: floats(EdgeTAM.get(r, "memory_features")), positions: floats(EdgeTAM.get(r, "memory_positions"))))
      if recent.count >= Self.slots { recent.removeFirst() }
      pointers.insert(floats(EdgeTAM.get(r, "object_pointer")), at: 0)
      if pointers.count >= Self.pointerSlots { pointers.removeLast()
    }
    }
  }
}

/// Mask logits for a view of the frame -> a mask of that view. A logit of +-2 is taken as fully in / out.
func enlarge(_ logits: [Float], _ box: Box = wholeFrame) -> Mask {
  let n = Int(Double(logits.count).squareRoot()), bw = box.w, bh = box.h
  var out = Bytes(repeating: 0, count: bw * bh)
  let sx = Float(n) / Float(bw), sy = Float(n) / Float(bh)
  let cols = (0..<bw).map { x -> (Int, Int, Float) in
    let f = min(Float(n - 1), max(0, (Float(x) + 0.5) * sx - 0.5)); let i = Int(f)
    return (i, min(n - 1, i + 1), f - Float(i))
  }
  for y in 0..<bh {
    let f = min(Float(n - 1), max(0, (Float(y) + 0.5) * sy - 0.5))
    let a = Int(f) * n, b = min(n - 1, Int(f) + 1) * n, fy = f - Float(Int(f))
    for x in 0..<bw {
      let (i, j, fx) = cols[x]
      let v = (logits[a + i] * (1 - fx) + logits[a + j] * fx) * (1 - fy) + (logits[b + i] * (1 - fx) + logits[b + j] * fx) * fy
      if v > -2 { out[y * bw + x] = UInt8(min(255, (v + 2) * 63.75)) }
    }
  }
  return Mask(box: box, px: out)
}

// ---- Outlines -------------------------------------------------------------------------------

/// Full-frame matte from crisp masks limited to the grid cells in `keep`, plus `body` (rougher)
/// inside `core`, to fill what the crisp masks left out. Both limits are feathered over about two
/// cells so the place where a subject was separated from something doesn't look like a staircase.
func compose(_ edge: [Mask], keep: Bytes, body: Mask, core: Bytes) -> Bytes {
  func feather(_ g: Bytes) -> [Float] {
    var k = [Float](repeating: 0, count: GW * GH)
    for y in 0..<GH {
      for x in 0..<GW {
        var s: Float = 0, n: Float = 0
        for yy in max(0, y - 1)...min(GH - 1, y + 1) { for xx in max(0, x - 1)...min(GW - 1, x + 1) { s += g[yy * GW + xx] != 0 ? 1 : 0; n += 1 } }
        k[y * GW + x] = s / n
      }
    }
    return k
  }
  var out = Bytes(repeating: 0, count: W * H)
  func add(_ m: Mask, _ k: [Float]) {
    for y in m.box.y0..<m.box.y1 {
      let gy = min(Float(GH - 1), max(0, (Float(y) + 0.5) / Float(cell) - 0.5))
      let y0 = Int(gy) * GW, y1 = min(GH - 1, Int(gy) + 1) * GW, fy = gy - Float(Int(gy))
      for x in m.box.x0..<m.box.x1 {
        let v = m.px[(y - m.box.y0) * m.box.w + x - m.box.x0]
        if v == 0 { continue }
        let gx = min(Float(GW - 1), max(0, (Float(x) + 0.5) / Float(cell) - 0.5))
        let x0 = Int(gx), x1 = min(GW - 1, x0 + 1), fx = gx - Float(x0)
        let kk = (k[y0 + x0] * (1 - fx) + k[y0 + x1] * fx) * (1 - fy) + (k[y1 + x0] * (1 - fx) + k[y1 + x1] * fx) * fy
        let r = UInt8(Float(v) * max(0, min(1, (kk - 0.25) * 2)))
        if r > out[y * W + x] { out[y * W + x] = r }
      }
    }
  }
  let k = feather(keep)
  for m in edge { add(m, k) }
  add(body, feather(core))
  return out
}

/// Sharpens a rough mask with a foreground mask of a close-up, where the two agree.
@available(macOS 15.0, *)
func refine(_ rough: Mask, _ f: Frame) -> Bytes {
  let g = rough.grid()
  guard let b = bounds(g) else { return rough.px }
  let keep = grow(g, 2)
  let edge = f.foreground(in: viewOf(b, 1.3)).filter { overlap($0.grid(), g) > 0 }
  let found = edge.reduce(Bytes(repeating: 0, count: GW * GH)) { either($0, $1.grid()) }
  if iou(both(found, keep), g) < 0.7 { return rough.px }
  return compose(edge, keep: keep, body: rough, core: grow(g, -2))
}

// ---- Clicks ---------------------------------------------------------------------------------

struct Click {
  let add: Bool
  let part: Bool
  let x: Double, y: Double
  let outline: [Double]  // x, y, x, y ... when it was drawn
  let key: String
  init?(_ s: Substring) {
    let parts = s.split(separator: ":")
    let v = (parts.last ?? "").split(separator: ",").compactMap { Double($0) }
    guard parts.count == 2, ["a", "s", "ap", "sp", "ao", "so"].contains(parts[0]), v.count >= 2 else { return nil }
    let drawn = parts[0].hasSuffix("o")
    guard drawn ? v.count >= 6 && v.count % 2 == 0 : v.count == 2 else { return nil }
    outline = drawn ? v.map { min(1, max(0, $0)) } : []
    key = String(parts[1])
    add = parts[0].hasPrefix("a"); part = parts[0].hasSuffix("p"); x = min(1, max(0, v[0])); y = min(1, max(0, v[1]))
  }
}

@available(macOS 15.0, *)
final class Picker {
  let net: EdgeTAM
  let frame: Frame
  let features: MLFeatureProvider
  private var cache: [String: Region] = [:]
  private var persons: [Int: Bytes] = [:]
  private var views: [String: MLFeatureProvider] = [:]

  init(_ net: EdgeTAM, _ bgra: Bytes) {
    self.net = net
    frame = Frame(bgra)
    features = net.encode(bgra)
  }

  /// What is under a click. Hovering asks for many of these, so each part is only worked out when used.
  final class Region {
    lazy var part: Bytes = findPart()  // only the bit under the click
    lazy var whole: Bytes = findWhole(self)  // the person or object it belongs to
    lazy var pointer: [Float]? = findPointer(self)  // EdgeTAM's description, if it saw the whole thing
    private let findPart: () -> Bytes, findWhole: (Region) -> Bytes, findPointer: (Region) -> [Float]?
    init(part: @escaping () -> Bytes, whole: @escaping (Region) -> Bytes, pointer: @escaping (Region) -> [Float]? = { _ in nil }) {
      findPart = part
      findWhole = whole
      findPointer = pointer
    }
  }

  private func region(_ c: Click) -> Region {
    if let hit = cache[c.key] { return hit }
    let got: Region
    if !c.outline.isEmpty {
      got = Region(part: { [unowned self] in fill(c.outline) }, whole: { [unowned self] in inside($0.part) })
    } else {
      let here = min(GH - 1, Int(c.y * Double(H)) / cell) * GW + min(GW - 1, Int(c.x * Double(W)) / cell)
      var seen: EdgeTAM.Guess?
      let guess = { [unowned self] () -> EdgeTAM.Guess in
        if seen == nil { seen = net.at(c.x, c.y, features) }
        return seen!
      }
      got = Region(
        part: { [unowned self] in part(c, guess, here) },
        whole: { [unowned self] r in frame.people.indices.first { frame.people[$0].grid[here] != 0 }.map(person) ?? object(c, here) ?? r.part },
        pointer: { r in
          iou(Mask(box: wholeFrame, px: r.part).grid(), Mask(box: wholeFrame, px: r.whole).grid()) > 0.7 ? guess().pointer : nil
        })
    }
    if cache.count > 200 { cache = [:] }  // each holds a mask or two
    cache[c.key] = got
    return got
  }

  /// Works out what doesn't depend on where the click will be, so the first one is quick too.
  func warm() {
    for i in frame.people.indices { _ = person(i) }
    _ = frame.hands.count + frame.faces.count
  }

  /// EdgeTAM's answer for a point, looking at one part of the frame.
  private func look(_ x: Double, _ y: Double, _ box: Box) -> (mask: Mask, quality: Float) {
    let key = "\(box.x0) \(box.y0) \(box.w) \(box.h)"
    let f = views[key] ?? net.encode(frame.bgra, box)
    views[key] = f
    let g = net.at((x * Double(W) - Double(box.x0)) / Double(box.w), (y * Double(H) - Double(box.y0)) / Double(box.h), f)
    return (enlarge(g.logits, box), g.quality)
  }

  /// Only what is under the point, not all of what it belongs to.
  private func part(_ c: Click, _ guess: () -> EdgeTAM.Guess, _ here: Int) -> Bytes {
    // Faces and hands have no edges of their own towards the hair, neck or arm that a network would
    // agree on. Vision knows where they are, which decides between EdgeTAM's answers.
    if let p = (frame.hands + frame.faces).first(where: { grow($0.area, 1)[here] != 0 }), let b = bounds(p.area) {
      let view = viewOf(b, 2)
      let limit = grow(p.area, max(1, max(b.w, b.h) / 14))
      var best: (Mask, Double)?
      for (x, y) in [(c.x, c.y)] + p.inside where x > 0 && y > 0 && x < 1 && y < 1 {
        let m = look(x, y, view).mask
        let s = iou(both(m.grid(), limit), p.area)
        if s > best?.1 ?? 0 { best = (m, s) }
      }
      let none = Bytes(repeating: 0, count: GW * GH)
      if let (m, s) = best, s > 0.55 { return compose([m], keep: limit, body: m, core: none) }
      // No clear answer: the detected shape, cut to the person's outline.
      let skin = frame.people.map(\.mask)
      if !skin.isEmpty { return compose(skin, keep: p.area, body: skin[0], core: none) }
    }
    let rough = enlarge(guess().logits)
    // Small things look better from close by, as long as it's still the same thing.
    if let b = bounds(rough.grid()) {
      let view = viewOf(b, 1.6)
      if view.w * 4 < W * 3 || view.h * 4 < H * 3 {
        let close = look(c.x, c.y, view)
        if iou(close.mask.grid(), rough.grid()) > 0.6 { return compose([close.mask], keep: grow(rough.grid(), 2), body: close.mask, core: close.mask.grid()) }
      }
    }
    return refine(rough, frame)
  }

  /// The area of a drawn outline (even-odd, one sample per pixel).
  private func fill(_ p: [Double]) -> Bytes {
    var out = Bytes(repeating: 0, count: W * H)
    let n = p.count / 2
    for y in 0..<H {
      let fy = Double(y) + 0.5
      var xs: [Double] = []
      for i in 0..<n {
        let j = (i + 1) % n
        let x0 = p[i * 2] * Double(W), y0 = p[i * 2 + 1] * Double(H), x1 = p[j * 2] * Double(W), y1 = p[j * 2 + 1] * Double(H)
        if (y0 <= fy) != (y1 <= fy) { xs.append(x0 + (fy - y0) / (y1 - y0) * (x1 - x0)) }
      }
      xs.sort()
      for k in stride(from: 0, to: xs.count - 1, by: 2) {
        let a = max(0, Int(xs[k].rounded())), b = min(W, Int(xs[k + 1].rounded()))
        if a < b { for x in a..<b { out[y * W + x] = 255 } }
      }
    }
    return out
  }

  /// What a rough outline was drawn around: things that lie (almost) wholly inside it, else the
  /// part of a bigger thing that does, else just the outlined area itself.
  private func inside(_ raw: Bytes) -> Bytes {
    let area = Mask(box: wholeFrame, px: raw).grid(), size = count(area)
    guard let b = bounds(area) else { return raw }
    let limit = grow(area, 2)
    let near = frame.people.map(\.mask) + frame.foreground(in: viewOf(b, 1.3)) + frame.foreground(in: viewOf(b, 2))
    let none = Bytes(repeating: 0, count: GW * GH)
    let cut = { (use: [Mask], keep: Bytes) in compose(use, keep: keep, body: Mask(box: wholeFrame, px: raw), core: none) }
    let whole = near.filter { m in let g = m.grid(), n = count(g); return n > 0 && overlap(g, limit) * 10 >= n * 8 }
    let found = whole.reduce(none) { either($0, $1.grid()) }
    if count(found) * 5 >= size { return cut(whole, both(grow(found, 2), limit)) }
    // Things too plain for the foreground masks: ask EdgeTAM at points spread over the area.
    var parts: [Mask] = []
    for i in 1...4 {
      for j in 1...4 {
        let gx = b.x0 + b.w * (2 * i - 1) / 8, gy = b.y0 + b.h * (2 * j - 1) / 8
        if area[gy * GW + gx] == 0 { continue }
        let guess = net.at((Double(gx) + 0.5) / Double(GW), (Double(gy) + 0.5) / Double(GH), features)
        let m = enlarge(guess.logits), g = m.grid(), n = count(g)
        if guess.quality > 0.6, n > 0, overlap(g, limit) * 10 >= n * 9 { parts.append(m) }
      }
    }
    let pieces = parts.reduce(none) { either($0, $1.grid()) }
    if count(pieces) * 3 >= size { return cut(parts, limit) }
    let edge = near.reduce(none) { either($0, $1.grid()) }
    if overlap(edge, area) * 3 >= size { return cut(near, limit) }
    return raw
  }

  /// The whole thing under a click. EdgeTAM is as happy with a sticker as with the bottle it is on;
  /// Apple's foreground masks know about whole things but only see the most prominent ones, so look
  /// through growing squares around the click until one has the thing completely inside it.
  private func object(_ c: Click, _ here: Int) -> Bytes? {
    let short = Double(min(W, H)), nobody = grow(frame.everyone(), 1)
    for side in [0.25, 0.4, 0.6, 0.9, 0] {
      let box = side == 0 ? wholeFrame : square(c.x * Double(W), c.y * Double(H), short * side)
      for m in frame.foreground(in: box) {
        let g = m.grid()
        if g[here] == 0 { continue }
        guard let piece = pieces(minus(g, nobody)).first(where: { $0[here] != 0 }), let b = bounds(piece) else { continue }
        // Cut off by the square (the edge of the picture itself doesn't count)?
        let cut = (box.x0 > 0 && b.x0 * cell <= box.x0 + cell) || (box.y0 > 0 && b.y0 * cell <= box.y0 + cell)
          || (box.x1 < W && b.x1 * cell >= box.x1 - cell) || (box.y1 < H && b.y1 * cell >= box.y1 - cell)
        if cut || count(piece) * 2000 < GW * GH { continue }
        // Look again with the thing filling the view, for a crisp outline.
        let again = frame.foreground(in: viewOf(b, 1.6)).filter { $0.grid()[here] != 0 }
        let use = again.first.map { iou(minus($0.grid(), nobody), piece) > 0.6 ? $0 : m } ?? m
        let keep: Bytes = pieces(minus(use.grid(), nobody)).first(where: { $0[here] != 0 }) ?? piece
        return compose([use], keep: grow(keep, 2), body: use, core: Bytes(repeating: 0, count: GW * GH))
      }
    }
    return nil
  }

  /// A whole person with what belongs to them (held, worn), without other people or separate
  /// larger objects they touch.
  private func person(_ i: Int) -> Bytes {
    if let hit = persons[i] { return hit }
    let got = outline(person: i)
    persons[i] = got
    return got
  }

  private func outline(person i: Int) -> Bytes {
    let p = frame.people[i]
    let others = minus(frame.everyone(except: i), p.grid)
    guard let b = bounds(p.grid) else { return p.mask.px }
    let near = grow(p.grid, 2), area = count(p.grid)
    let edge = frame.foreground(in: viewOf(b, 1.25)).filter { m in overlap(m.grid(), p.grid) * 10 > min(area, count(m.grid())) }
    let found = edge.reduce(Bytes(repeating: 0, count: GW * GH)) { either($0, $1.grid()) }
    var keep = near
    for piece in pieces(minus(minus(found, near), others)) where count(piece) * 10 < area { keep = either(keep, grow(piece, 2)) }
    // The person network's half-tones are guesses, not soft edges: use only what it is sure of.
    let sure = Mask(box: p.mask.box, px: p.mask.px.map { $0 > 160 ? UInt8(min(255, (Int($0) - 160) * 4)) : 0 })
    return compose(edge, keep: minus(keep, others), body: sure, core: minus(p.grid, others))
  }

  struct Selection {
    var mask: Bytes
    var region: Region?  // what it was picked as, while it is still exactly that
  }

  /// Separate subjects are kept apart, so each gets its own tracker; a click on another part of
  /// the same thing (or something touching it) extends it.
  func select(_ clicks: [Click]) -> [Selection] {
    var out: [Selection] = []
    for c in clicks {
      let at = region(c)
      if !c.add {
        // One cell further than the mask itself, so no rim of it stays behind.
        // The whole thing under the click, unless that is (most of) the selection: then only the part.
        let whole = grow(Mask(box: wholeFrame, px: at.whole).grid(), 1)
        for i in out.indices {
          let now = Mask(box: wholeFrame, px: out[i].mask).grid()
          let gone = c.part || !c.outline.isEmpty || overlap(whole, now) * 10 > count(now) * 6 ? at.part : at.whole
          let limit = grow(Mask(box: wholeFrame, px: gone).grid(), 1)
          for y in 0..<H { for x in 0..<W where gone[y * W + x] != 0 || limit[(y / cell) * GW + x / cell] != 0 { out[i].mask[y * W + x] = 0 } }
          out[i].region = nil
        }
        continue
      }
      let m = c.part ? at.part : at.whole
      let g = grow(Mask(box: wholeFrame, px: m).grid(), 1)
      if count(g) == 0 { continue }
      if let i = out.indices.first(where: { overlap(g, Mask(box: wholeFrame, px: out[$0].mask).grid()) > 0 }) {
        for k in 0..<m.count { out[i].mask[k] = max(out[i].mask[k], m[k]) }
        out[i].region = nil
      } else {
        out.append(Selection(mask: m, region: c.part || !c.outline.isEmpty ? nil : at))
      }
    }
    return out.filter { count(Mask(box: wholeFrame, px: $0.mask).grid()) > 0 }
  }
}

/// Follows one selected subject, and decides whether what the tracker found is really it.
@available(macOS 15.0, *)
final class Follower {
  private let track: EdgeTAM.Track
  private let look: [Float]  // its colours on the first frame
  private var shaky = false  // the previous frame was doubtful
  private var last: Bytes?  // where it was in the previous frame, if it was there

  init(_ net: EdgeTAM, _ picker: Picker, _ s: Picker.Selection) {
    track = EdgeTAM.Track(net, picker.features, mask: s.mask, pointer: s.region?.pointer)
    last = Mask(box: wholeFrame, px: s.mask).grid()
    look = palette(picker.frame.bgra, last!)
  }

  func next(_ features: MLFeatureProvider, _ frame: Frame) -> Bytes? {
    let found = track.find(features)
    let rough = enlarge(found.logits)
    let g = rough.grid()
    // While it is in view a low score is fine (it may be half hidden). Once it was gone, e.g.
    // after a cut to another shot, only something that clearly looks like it counts as its return.
    let sure = found.quality > 0.5 && (last != nil ? found.score > 1 : found.score > 2 && alike(palette(frame.bgra, g), look) > 0.85)
    guard sure, count(g) > 0 else {
      // One doubtful frame, such as a fast blurred movement, isn't gone yet: show its best guess.
      let doubtful = last != nil && !shaky && found.score > 0 && count(g) > 0
      shaky = doubtful
      if !doubtful { last = nil }
      return doubtful ? refine(rough, frame) : nil
    }
    shaky = false
    track.remember(found)
    last = g
    return refine(rough, frame)
  }
}

// ---- Main loop ------------------------------------------------------------------------------

func readFrame() -> Bytes? {
  var buf = Bytes(repeating: 0, count: W * H * 4)
  var got = 0
  while got < buf.count {
    let n = buf.withUnsafeMutableBytes { fread($0.baseAddress! + got, 1, $0.count - got, stdin) }
    if n <= 0 { return nil }
    got += n
  }
  return buf
}

func emit(_ masks: [Bytes]) {
  var out = masks.first ?? Bytes(repeating: 0, count: W * H)
  for m in masks.dropFirst() { for i in 0..<out.count where m[i] > out[i] { out[i] = m[i] } }
  out.withUnsafeBytes { _ = fwrite($0.baseAddress!, 1, $0.count, maskOut) }
  fflush(maskOut)
}

if #available(macOS 15.0, *) {
  let net = EdgeTAM()
  guard let first = readFrame() else { fail(2, "no frame") }
  let picker = Picker(net, first)
  if args[1] == "pick" {
    picker.warm()
    while let line = readLine() {
      autoreleasepool { emit(picker.select(line.split(separator: " ").compactMap { Click($0) }).map(\.mask)) }
    }
  } else {
    let selected = picker.select(args.dropFirst(5).compactMap { Click($0[...]) })
    if selected.isEmpty { fail(5, "Nothing is selected") }
    let followers = selected.map { Follower(net, picker, $0) }
    emit(selected.map(\.mask))
    while let bytes = readFrame() {
      autoreleasepool {
        let features = net.encode(bytes)
        let frame = Frame(bytes)
        emit(followers.compactMap { $0.next(features, frame) })
      }
    }
  }
}
