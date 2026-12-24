import AppKit
import ApplicationServices
let pid=pid_t(CommandLine.arguments[1])!
let app=AXUIElementCreateApplication(pid);AXUIElementSetMessagingTimeout(app,2)
func a(_ e:AXUIElement,_ k:String)->AnyObject?{var v:AnyObject?;return AXUIElementCopyAttributeValue(e,k as CFString,&v) == .success ? v:nil}
func acts(_ e:AXUIElement)->String{var v:CFArray?;AXUIElementCopyActionNames(e,&v);return ((v as? [String]) ?? []).joined(separator:",")}
func s(_ e:AXUIElement,_ k:String)->String{(a(e,k) as? String).map{String($0.prefix(90))} ?? "-"}
func url(_ e:AXUIElement)->String{var c:AXUIElement?=e;var o:[String]=[];while let x=c{if s(x,"AXRole")=="AXWebArea"{o.append("\(a(x,"AXURL") ?? "nil" as AnyObject)")};c=a(x,"AXParent").map{$0 as! AXUIElement}};return o.joined(separator:" < ")}
func line(_ e:AXUIElement)->String{"\(s(e,"AXRole")) title=\(s(e,"AXTitle")) desc=\(s(e,"AXDescription")) [\(acts(e))]"}
func show(_ t:String){guard let f=a(app,"AXFocusedUIElement") else{print("FOCUS",t,"-> none");return};let e=f as! AXUIElement;print("FOCUS",t,"->",line(e),"| in",url(e))}
func walk(_ e:AXUIElement,_ n:Int,_ web:Bool,_ o:inout [AXUIElement],_ p:Bool){if n>30{return};let w=web||s(e,"AXRole")=="AXWebArea";o.append(e)
 if p&&w{print(String(repeating:" ",count:n)+line(e)+(s(e,"AXRole")=="AXWebArea" ? " URL "+url(e):""))}
 for c in (a(e,"AXChildren") as? [AXUIElement]) ?? []{walk(c,n+1,w,&o,p)}}
func dump(_ t:String)->[AXUIElement]{print("--",t);var o:[AXUIElement]=[];walk(app,0,false,&o,true);show(t);return o}
func center(_ e:AXUIElement)->CGPoint{var p=CGPoint.zero,z=CGSize.zero;if let v=a(e,"AXPosition"){AXValueGetValue(v as! AXValue,.cgPoint,&p)};if let v=a(e,"AXSize"){AXValueGetValue(v as! AXValue,.cgSize,&z)};return CGPoint(x:p.x+z.width/2,y:p.y+z.height/2)}
func click(_ p:CGPoint){for t in [CGEventType.leftMouseDown,.leftMouseUp]{CGEvent(mouseEventSource:nil,mouseType:t,mouseCursorPosition:p,mouseButton:.left)!.post(tap:.cghidEventTap);usleep(60000)}}
func key(_ k:CGKeyCode){for d in [true,false]{CGEvent(keyboardEventSource:nil,virtualKey:k,keyDown:d)!.post(tap:.cghidEventTap);usleep(60000)}}
print("trusted",AXIsProcessTrusted())
AXUIElementSetAttributeValue(app,"AXEnhancedUserInterface" as CFString,kCFBooleanTrue)
NSRunningApplication(processIdentifier:pid)!.activate();sleep(1)
var all=dump("loaded")
if let f=all.first(where:{s($0,"AXRole")=="AXTextField" && s($0,"AXDescription")=="Enter your password"}){
 AXUIElementPerformAction(f,"AXPress" as CFString);sleep(1);show("after AXPress on the field")
 click(center(f));sleep(2);all=dump("after a real click on the field")
 key(125);sleep(2);all=dump("after Down");key(125);sleep(1);show("after Down twice")}
for n in ["Use passkey","Other button"]{if let b=all.first(where:{s($0,"AXTitle")==n}){AXUIElementSetAttributeValue(b,"AXFocused" as CFString,kCFBooleanTrue);usleep(400000);show("focus set on "+n)}}
