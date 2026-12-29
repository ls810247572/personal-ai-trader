Option Explicit

Dim fso, sh, baseDir, nodeBin, i, skipBrowser, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)

skipBrowser = False
If WScript.Arguments.Count > 0 Then
  If WScript.Arguments(0) = "--no-browser" Then
    skipBrowser = True
  End If
End If

Function IsServerHealthy()
  Dim xhr, st, errNum
  IsServerHealthy = False
  On Error Resume Next
  Set xhr = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Set xhr = CreateObject("MSXML2.ServerXMLHTTP")
  End If
  xhr.setTimeouts 500, 500, 500, 800
  xhr.Open "GET", "http://127.0.0.1:3888/api/health", False
  xhr.Send
  errNum = Err.Number
  st = 0
  If errNum = 0 Then
    st = xhr.Status
    errNum = Err.Number
  End If
  Err.Clear
  On Error GoTo 0
  If errNum = 0 Then
    If st = 200 Then
      IsServerHealthy = True
    End If
  End If
End Function

If Not IsServerHealthy() Then
  sh.CurrentDirectory = baseDir
  nodeBin = "node.exe"
  If fso.FileExists("C:\Program Files\nodejs\node.exe") Then
    nodeBin = """C:\Program Files\nodejs\node.exe"""
  End If
  cmd = nodeBin & " """ & baseDir & "\src\server.js"""
  sh.Run cmd, 0, False

  For i = 1 To 24
    WScript.Sleep 250
    If IsServerHealthy() Then Exit For
  Next
End If

If Not skipBrowser Then
  sh.Run "http://127.0.0.1:3888/kline.html", 1, False
End If
