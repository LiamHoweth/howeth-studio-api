// Backend Franchise text-escape fixture generator (scratch only). Takes a franchise.2026.4 snapshot the Unity core
// produced (the rules4-week2-stored row of unity-franchise-2026.1-2026.4.jsonl.gz), renames squad players with
// non-ASCII, control-character, quote/backslash and lone-surrogate names through the core's own DartJson, then has
// the real FranchiseSnapshot.Decode/Encode produce the canonical bytes. The backend's canonical-bytes check
// (JSON.stringify(JSON.parse(source)) === source) is checked against these producer bytes.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Elevenward.Core.Compat;
using Elevenward.Core.Franchise;

namespace FranchiseTextFixtureGen
{
    public static class Program
    {
        static readonly string[] Names =
        {
            "José Ñúñez", "Łukasz Żółć", "Søren Ødegård", "Gökhan Şahin", "李明", "Kylé 😀",
            "Quote \" and back\\slash", "Tab\tnew\nline\rfeed\fbell\u0007\u0001\u001f del\u007f",
            "Lone \uD800 lead", "Lone \uDC00 trail", "Line\u2028Para\u2029", "Slash / </script>",
        };

        public static int Main(string[] args)
        {
            if (args.Length != 2) { Console.Error.WriteLine("usage: <input jsonl.gz> <output jsonl.gz>"); return 2; }
            string baseSource = null;
            using (var reader = new StreamReader(new GZipStream(File.OpenRead(args[0]), CompressionMode.Decompress), new UTF8Encoding(false)))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.GetProperty("name").GetString() == "rules4-week2-stored")
                        baseSource = doc.RootElement.GetProperty("source").GetString();
                }
            }
            if (baseSource == null) throw new InvalidOperationException("rules4-week2-stored not found");
            var map = DartCast.AsMap(DartJson.Decode(baseSource));
            var players = DartCast.AsList(DartCast.AsMap(map["squad"])["players"]);
            for (var i = 0; i < Names.Length && i < players.Count; i++) DartCast.AsMap(players[i])["name"] = Names[i];
            var snapshot = FranchiseSnapshot.Decode(DartJson.Encode(map));
            var source = snapshot.Encode();
            if (FranchiseSnapshot.Decode(source).Encode() != source) throw new InvalidOperationException("not canonical");
            string sha;
            using (var hash = SHA256.Create())
            {
                var sb = new StringBuilder(64);
                foreach (var b in hash.ComputeHash(new UTF8Encoding(false).GetBytes(source))) sb.Append(b.ToString("x2"));
                sha = sb.ToString();
            }
            var row = new Dictionary<string, object>
            {
                ["name"] = "rules4-text-escapes", ["id"] = snapshot.Id, ["rulesVersion"] = snapshot.RulesVersion,
                ["revision"] = snapshot.Revision, ["sha256"] = sha,
                // Encode() escapes lone surrogates as \udxxx text, so the source itself is well-formed UTF-16.
                ["source"] = source,
            };
            var json = JsonSerializer.Serialize(row);
            using (var output = new GZipStream(File.Create(args[1]), CompressionLevel.SmallestSize))
            {
                var bytes = new UTF8Encoding(false).GetBytes(json + "\n");
                output.Write(bytes, 0, bytes.Length);
            }
            Console.WriteLine($"wrote {args[1]}: {source.Length} UTF-16 units, sha256 {sha}");
            return 0;
        }
    }
}
