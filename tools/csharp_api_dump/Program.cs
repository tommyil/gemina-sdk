// Prints the public API of a .NET assembly, one line per type or member, sorted (ordinal). Each
// line is "<key>\t<signature>": the key names the type or member (overloads share it), the
// signature is everything a caller compiles against.
//
// Usage: ApiDump <assembly.dll> <dependency-dir>
//
// The assembly is read through MetadataLoadContext: nothing in it runs. <dependency-dir> holds the
// assemblies it references (a build with CopyLocalLockFileAssemblies=true); the running runtime's
// own directory supplies the framework. A member is listed when code outside the assembly can use
// it: public, protected, or protected internal. Properties are not listed separately: their get_
// and set_ accessors carry their types.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;

internal static class Program
{
    private const BindingFlags Declared =
        BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance | BindingFlags.Static | BindingFlags.DeclaredOnly;

    private static int Main(string[] args)
    {
        if (args.Length != 2)
        {
            Console.Error.WriteLine("usage: ApiDump <assembly.dll> <dependency-dir>");
            return 2;
        }

        var target = Path.GetFullPath(args[0]);
        var references = Directory.GetFiles(args[1], "*.dll")
            .Where(path => !string.Equals(Path.GetFileName(path), Path.GetFileName(target), StringComparison.OrdinalIgnoreCase))
            .Concat(Directory.GetFiles(RuntimeEnvironment.GetRuntimeDirectory(), "*.dll"))
            .Append(target);

        using (var context = new MetadataLoadContext(new PathAssemblyResolver(references)))
        {
            var lines = new List<string>();
            foreach (var type in context.LoadFromAssemblyPath(target).GetTypes().Where(IsVisible))
            {
                lines.Add(TypeLine(type));
                lines.AddRange(MemberLines(type));
            }

            lines.Sort(StringComparer.Ordinal);
            Console.Out.NewLine = "\n";
            foreach (var line in lines)
            {
                Console.Out.WriteLine(line);
            }
        }

        return 0;
    }

    private static bool IsVisible(Type type) =>
        type.IsPublic ||
        ((type.IsNestedPublic || type.IsNestedFamily || type.IsNestedFamORAssem) && IsVisible(type.DeclaringType));

    private static bool IsVisible(MethodBase method) => method.IsPublic || method.IsFamily || method.IsFamilyOrAssembly;

    private static bool IsVisible(FieldInfo field) => field.IsPublic || field.IsFamily || field.IsFamilyOrAssembly;

    private static string TypeLine(Type type)
    {
        string kind;
        if (type.IsInterface)
        {
            kind = "interface";
        }
        else if (type.IsEnum)
        {
            kind = "enum";
        }
        else if (type.IsValueType)
        {
            kind = "struct";
        }
        else
        {
            kind = (type.IsAbstract && type.IsSealed ? "static " : type.IsAbstract ? "abstract " : type.IsSealed ? "sealed " : "") + "class";
        }

        var bases = new List<string>();
        if (type.BaseType != null && !type.IsEnum && !type.IsValueType)
        {
            bases.Add(Name(type.BaseType));
        }

        bases.AddRange(type.GetInterfaces().Select(Name).OrderBy(name => name, StringComparer.Ordinal));
        return $"{Name(type)}\t{Name(type)} {kind}" + (bases.Count > 0 ? " : " + string.Join(", ", bases) : "");
    }

    private static IEnumerable<string> MemberLines(Type type)
    {
        var owner = Name(type);
        foreach (var ctor in type.GetConstructors(Declared).Where(IsVisible))
        {
            yield return $"{owner}::{ctor.Name}\t{owner}::{ctor.Name}({Parameters(ctor)}) {Access(ctor)}";
        }

        foreach (var method in type.GetMethods(Declared).Where(IsVisible))
        {
            var generic = method.IsGenericMethodDefinition
                ? "<" + string.Join(", ", method.GetGenericArguments().Select(Name)) + ">"
                : "";
            var modifiers = method.IsAbstract ? " abstract" : method.IsVirtual && !method.IsFinal ? " virtual" : "";
            yield return $"{owner}::{method.Name}\t{owner}::{method.Name}{generic}({Parameters(method)}) : {Name(method.ReturnType)} {Access(method)}{modifiers}";
        }

        foreach (var field in type.GetFields(Declared).Where(IsVisible))
        {
            var constant = field.IsLiteral ? " = " + Literal(field.GetRawConstantValue()) : "";
            var modifiers = (field.IsStatic && !field.IsLiteral ? " static" : "") + (field.IsInitOnly ? " readonly" : "");
            yield return $"{owner}::{field.Name}\t{owner}::{field.Name} : {Name(field.FieldType)}{constant} {(field.IsPublic ? "public" : "protected")}{modifiers}";
        }

        foreach (var evt in type.GetEvents(Declared).Where(e => e.AddMethod != null && IsVisible(e.AddMethod)))
        {
            yield return $"{owner}::{evt.Name}\t{owner}::{evt.Name} : event {Name(evt.EventHandlerType)}";
        }
    }

    private static string Access(MethodBase method) =>
        (method.IsPublic ? "public" : "protected") + (method.IsStatic ? " static" : "");

    private static string Parameters(MethodBase method) =>
        string.Join(", ", method.GetParameters().Select(p =>
            $"{Name(p.ParameterType)} {p.Name}" + (p.HasDefaultValue ? " = " + Literal(p.RawDefaultValue) : "")));

    private static string Literal(object value)
    {
        switch (value)
        {
            case null:
                return "null";
            case string text:
                return "\"" + text + "\"";
            case IFormattable formattable:
                return formattable.ToString(null, CultureInfo.InvariantCulture);
            default:
                return value.ToString();
        }
    }

    private static string Name(Type type)
    {
        if (type.IsByRef)
        {
            return Name(type.GetElementType()) + "&";
        }

        if (type.IsArray)
        {
            return Name(type.GetElementType()) + "[" + new string(',', type.GetArrayRank() - 1) + "]";
        }

        if (type.IsPointer)
        {
            return Name(type.GetElementType()) + "*";
        }

        if (type.IsGenericParameter)
        {
            return type.Name;
        }

        var name = type.Name;
        var tick = name.IndexOf('`');
        if (tick >= 0)
        {
            name = name.Substring(0, tick);
        }

        name = type.IsNested
            ? Name(type.DeclaringType) + "+" + name
            : (string.IsNullOrEmpty(type.Namespace) ? name : type.Namespace + "." + name);
        return type.IsGenericType
            ? name + "<" + string.Join(", ", type.GetGenericArguments().Select(Name)) + ">"
            : name;
    }
}
