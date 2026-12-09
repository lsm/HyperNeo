import AppKit
import Foundation
import Vision

let directory = CommandLine.arguments[1]
let imageURL = URL(fileURLWithPath: directory).appendingPathComponent("phone.png")
let resultsURL = URL(fileURLWithPath: directory).appendingPathComponent("observed.json")
let data = try Data(contentsOf: resultsURL)
let results = try JSONSerialization.jsonObject(with: data) as! [String: Any]
let origin = results["origin"] as! String
let request = VNDetectBarcodesRequest()
request.symbologies = [.qr]
try VNImageRequestHandler(url: imageURL).perform([request])
let codes = (request.results ?? []).compactMap(\.payloadStringValue)
guard codes.count == 1, let parts = URLComponents(string: codes[0]),
      parts.scheme == "hyperneo", parts.host == "join",
      parts.queryItems?.count == 1, parts.queryItems?.first?.name == "a",
      parts.queryItems?.first?.value == origin else {
  fatalError("Screenshot QR did not decode to the expected join origin")
}
print("PASS: screenshot QR decodes to the expected HTTPS join origin; count=\(codes.count)")
