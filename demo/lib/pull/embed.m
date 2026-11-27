// Reads English text from stdin and returns packed Float32 sentence vectors.
#import <Foundation/Foundation.h>
#import <NaturalLanguage/NaturalLanguage.h>
int main(void) {
    @autoreleasepool {
        NLEmbedding *model = [NLEmbedding sentenceEmbeddingForLanguage:NLLanguageEnglish];
        if (!model || model.dimension > 4096) return 1;
        NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        NSArray *texts = [NSJSONSerialization JSONObjectWithData:input options:0 error:nil];
        if (![texts isKindOfClass:[NSArray class]]) return 2;
        for (NSString *text in texts) {
            @autoreleasepool {
                NSMutableData *data = [NSMutableData dataWithLength:model.dimension * sizeof(float)];
                [model getVector:(float *)data.mutableBytes forString:text];
                fwrite(data.bytes, 1, data.length, stdout);
            }
        }
    }
    return 0;
}
